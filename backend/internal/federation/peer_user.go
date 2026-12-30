package federation

import (
	"database/sql"
	"encoding/base64"
	"io"
	"os"
	"regexp"
	"strconv"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/avatar"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

const peerAvatarLimit = 32 << 10

var (
	peerAvatarURI        = regexp.MustCompile(`^data:(image/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$`)
	peerHandleSeparators = regexp.MustCompile(`[^a-z0-9_.-]+`)
)

// Avatars are optional. Only small local assets travel via the browser.
func (s *Service) peerAvatarData(userID string) string {
	var path string
	if err := s.Store.DB.QueryRow("SELECT path FROM avatars WHERE user_id=?", userID).Scan(&path); err != nil {
		return ""
	}
	file, err := s.Store.Files.Stat("avatar:"+userID, path)
	if err != nil || file == nil || file.Size <= 0 || file.Size > peerAvatarLimit {
		return ""
	}
	media := file.Type
	if media == "" {
		switch {
		case strings.HasSuffix(path, ".webp"):
			media = "image/webp"
		case strings.HasSuffix(path, ".png"):
			media = "image/png"
		default:
			media = "image/jpeg"
		}
	}
	if media != "image/webp" && media != "image/png" && media != "image/jpeg" {
		return ""
	}
	f, err := os.Open(file.Location)
	if err != nil {
		return ""
	}
	defer f.Close()
	raw, err := io.ReadAll(io.LimitReader(f, peerAvatarLimit+1))
	if err != nil || len(raw) == 0 || len(raw) > peerAvatarLimit {
		return ""
	}
	return "data:" + media + ";base64," + base64.StdEncoding.EncodeToString(raw)
}

func preparePeerAvatar(raw string) *avatar.PreparedAvatar {
	match := peerAvatarURI.FindStringSubmatch(strings.TrimSpace(raw))
	if match == nil {
		return nil
	}
	data, err := base64.StdEncoding.DecodeString(match[2])
	if err != nil || len(data) == 0 || len(data) > peerAvatarLimit {
		return nil
	}
	prepared, _ := avatar.PrepareAsset(data, match[1])
	return prepared
}

func peerAvailableHandle(tx *sql.Tx, preferred string) (string, error) {
	cleaned := peerHandleSeparators.ReplaceAllString(strings.ToLower(strings.TrimSpace(preferred)), "_")
	cleaned = strings.TrimLeft(cleaned, "_.-")
	base := cleaned[:min(len(cleaned), 32)]
	if len(base) < 2 {
		base = "user_" + httpx.NewUUID()[:6]
	}
	// The normalized base has no GLOB metacharacters. Check all suffixes in
	// one indexed query under the same transaction that creates the user.
	rows, err := tx.Query("SELECT handle FROM users WHERE handle=? OR handle GLOB ?", base, base+"_[0-9]*")
	if err != nil {
		return "", err
	}
	defer rows.Close()
	used := map[string]bool{}
	for rows.Next() {
		var name string
		if err = rows.Scan(&name); err != nil {
			return "", err
		}
		used[name] = true
	}
	if err = rows.Err(); err != nil {
		return "", err
	}
	if !used[base] {
		return base, nil
	}
	for i := 2; i < 1000; i++ {
		candidate := base + "_" + strconv.Itoa(i)
		if !used[candidate] {
			return candidate, nil
		}
	}
	return "user_" + httpx.NewUUID()[:10], nil
}

// UpsertPeerUser runs after verification and challenge consumption. A local
// account is identified by the persistent public key fingerprint. The handle
// is only a preference when provisioning a new user.
func (s *Service) UpsertPeerUser(payload PeerAssertion, pubKeyHash string, ts int64, allowProvision bool, denyMessage string) (*store.User, bool, error) {
	prepared := preparePeerAvatar(payload.Profile.AvatarData)
	now := httpx.FormatMillisISO(ts)
	var user *store.User
	var created bool
	err := s.Store.Transaction(func(tx *sql.Tx) error {
		var id string
		var disabled bool
		err := tx.QueryRow(`SELECT u.id,u.disabled FROM peer_identities p JOIN users u ON u.id=p.user_id
            WHERE p.public_key_hash=?`, pubKeyHash).Scan(&id, &disabled)
		switch err {
		case nil:
			if disabled {
				return httpx.Fail(403, "此账号已被管理员停用。", "account_disabled")
			}
			if _, err = tx.Exec("UPDATE users SET display_name=? WHERE id=?", payload.Profile.DisplayName, id); err != nil {
				return err
			}
			_, err = tx.Exec("UPDATE peer_identities SET issuer_origin=?,remote_handle=?,last_login_at=? WHERE public_key_hash=?", payload.Iss, payload.Profile.Handle, now, pubKeyHash)
		case sql.ErrNoRows:
			if !allowProvision {
				if denyMessage == "" {
					denyMessage = "当前站点暂未开放公开注册，请通过协作者分享链接加入。"
				}
				return httpx.Fail(403, denyMessage, "registration_closed")
			}
			id = httpx.NewUUID()
			created = true
			var handle string
			handle, err = peerAvailableHandle(tx, payload.Profile.Handle)
			if err != nil {
				return err
			}
			if _, err = tx.Exec(`INSERT INTO users(id,handle,display_name,password,site_role,created_at)
                VALUES(?,?,?,'',CASE WHEN EXISTS(SELECT 1 FROM users) THEN 'user' ELSE 'admin' END,?)`, id, handle, payload.Profile.DisplayName, now); err != nil {
				return err
			}
			_, err = tx.Exec(`INSERT INTO peer_identities(public_key_hash,public_key,user_id,issuer_origin,remote_handle,created_at,last_login_at)
                VALUES(?,?,?,?,?,?,?)`, pubKeyHash, payload.Pub, id, payload.Iss, payload.Profile.Handle, now, now)
		}
		if err != nil {
			return err
		}
		if prepared != nil {
			if _, err = s.Store.Avatars.Put(tx, id, prepared); err != nil {
				return err
			}
		}
		user, err = s.Store.UserByIDQ(tx, id)
		return err
	})
	if err != nil {
		return nil, false, err
	}
	return user, created, nil
}
