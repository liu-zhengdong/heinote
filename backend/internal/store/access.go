package store

import (
	"database/sql"
	"strconv"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/db"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
)

// ExternalScope converts an internal personal scope ("user:<id>") to the public "personal" alias.
func ExternalScope(scope string) string {
	if strings.HasPrefix(scope, "user:") {
		return "personal"
	}
	return scope
}

// MemberSpacesQ returns the subset of spaceIDs that userID is a member of.
func MemberSpacesQ(q Querier, userID string, spaceIDs []string) (map[string]bool, error) {
	out := make(map[string]bool, len(spaceIDs))
	if len(spaceIDs) == 0 {
		return out, nil
	}
	err := db.QueryInChunks(
		q,
		"SELECT space_id FROM members WHERE user_id=? AND space_id IN (",
		")",
		[]any{userID},
		spaceIDs,
		nil,
		func(rows *sql.Rows) error {
			var sid string
			if err := rows.Scan(&sid); err != nil {
				return err
			}
			out[sid] = true
			return nil
		},
	)
	return out, err
}

// SpaceMembersQ returns the subset of userIDs that belong to spaceID.
func SpaceMembersQ(q Querier, spaceID string, userIDs []string) (map[string]bool, error) {
	out := make(map[string]bool, len(userIDs))
	if len(userIDs) == 0 {
		return out, nil
	}
	err := db.QueryInChunks(
		q,
		"SELECT user_id FROM members WHERE space_id=? AND user_id IN (",
		")",
		[]any{spaceID},
		userIDs,
		nil,
		func(rows *sql.Rows) error {
			var uid string
			if err := rows.Scan(&uid); err != nil {
				return err
			}
			out[uid] = true
			return nil
		},
	)
	return out, err
}

// --- Scope, Role, KnowledgeBase, Quotas ---

func (s *Store) ScopeAllowed(actor Actor, requestedOrCanonical string) bool {
	if actor.TokenAllowedScopes == nil {
		return true
	}
	external := requestedOrCanonical
	if requestedOrCanonical == "user:"+actor.User.ID {
		external = "personal"
	}
	for _, allowed := range actor.TokenAllowedScopes {
		if allowed == external {
			return true
		}
	}
	return false
}

func (s *Store) RoleQ(q querier, actor Actor, spaceID string) (string, error) {
	if !s.ScopeAllowed(actor, spaceID) {
		return "", httpx.Fail(403, "此令牌未被授权访问该空间。", "scope_forbidden")
	}
	var role string
	err := q.QueryRow("SELECT role FROM members WHERE space_id=? AND user_id=?", spaceID, actor.User.ID).Scan(&role)
	if err == sql.ErrNoRows {
		return "", httpx.Fail(403, "没有此空间的访问权限。", "forbidden")
	}
	if err != nil {
		return "", err
	}
	return role, nil
}

func (s *Store) ManageQ(q querier, actor Actor, spaceID string) (string, error) {
	role, err := s.RoleQ(q, actor, spaceID)
	if err != nil {
		return "", err
	}
	if role != "owner" && role != "admin" {
		return "", httpx.Fail(403, "需要空间管理权限。", "forbidden")
	}
	return role, nil
}

func (s *Store) KnowledgeBaseQ(q querier, spaceID string) *KnowledgeBase {
	var kb KnowledgeBase
	var archived int
	err := q.QueryRow("SELECT home_page_id, description, archived, sort, revision, created_at FROM knowledge_bases WHERE space_id=?", spaceID).
		Scan(&kb.HomePageID, &kb.Description, &archived, &kb.Sort, &kb.Revision, &kb.CreatedAt)
	if err != nil {
		return nil
	}
	kb.Archived = archived != 0
	return &kb
}

func (s *Store) ScopeQ(q querier, actor Actor, requested string, write bool) (string, error) {
	if write && actor.TokenAccess == "read" {
		return "", httpx.Fail(403, "此令牌仅有读取权限。", "read_only")
	}
	if !s.ScopeAllowed(actor, requested) {
		return "", httpx.Fail(403, "此令牌未被授权访问该空间。", "scope_forbidden")
	}
	if requested == "personal" {
		return "user:" + actor.User.ID, nil
	}
	role, err := s.RoleQ(q, actor, requested)
	if err != nil {
		return "", err
	}
	if write && role == "viewer" {
		return "", httpx.Fail(403, "此空间仅可查看。", "read_only")
	}
	if write {
		if kb := s.KnowledgeBaseQ(q, requested); kb != nil && kb.Archived {
			return "", httpx.Fail(403, "知识库已归档，仅可查看。", "archived")
		}
	}
	return requested, nil
}

func (s *Store) OwnsScopeQ(q querier, actor Actor, scope string) bool {
	if scope == "user:"+actor.User.ID {
		return true
	}
	if strings.HasPrefix(scope, "user:") {
		return false
	}
	var role string
	if err := q.QueryRow("SELECT role FROM members WHERE space_id=? AND user_id=?", scope, actor.User.ID).Scan(&role); err != nil {
		return false
	}
	return role == "owner"
}

func (s *Store) SpaceSummaryQ(q querier, spaceID, name, role string, includeStorage bool) SpaceSummary {
	manager := role == "owner" || role == "admin"
	kb := s.KnowledgeBaseQ(q, spaceID)
	if includeStorage && kb != nil && manager {
		qd := s.quotaQ(q, "kb:"+spaceID)
		kb.Storage = &QuotaSummary{Used: qd.Used, Limit: qd.Limit, Over: qd.Over}
	}
	return SpaceSummary{
		SpaceID:          spaceID,
		Name:             name,
		Role:             role,
		CanInvite:        manager && (kb == nil || !kb.Archived),
		CanManageRoles:   manager,
		CanRemoveMembers: manager,
		CanLeave:         role != "owner",
		KnowledgeBase:    kb,
	}
}

// --- Quotas ---

func (s *Store) settingStringQ(q querier, key string) string {
	var v string
	_ = q.QueryRow("SELECT value FROM site_settings WHERE key=?", key).Scan(&v)
	return v
}

func (s *Store) quotaDefaultsQ(q querier) (personalBytes, teamBytes, teamCreation int64) {
	parseGB := func(key string, fallbackGB int64) int64 {
		f, err := strconv.ParseFloat(s.settingStringQ(q, key), 64)
		if err != nil || f <= 0 {
			return fallbackGB * GB
		}
		return int64(f * float64(GB))
	}
	personalBytes = parseGB("personalStorageGB", DefaultPersonalStorageGB)
	teamBytes = parseGB("teamStorageGB", DefaultTeamStorageGB)
	tc, err := strconv.ParseInt(s.settingStringQ(q, "teamCreation"), 10, 64)
	if err != nil || tc < 0 {
		tc = DefaultTeamCreationLimit
	}
	return personalBytes, teamBytes, tc
}

func (s *Store) scopesOfSubjectQ(q querier, subject string) []string {
	if strings.HasPrefix(subject, "user:") {
		userID := strings.TrimPrefix(subject, "user:")
		scopes := []string{subject, "avatar:" + userID}
		rows, err := q.Query("SELECT s.id FROM spaces s LEFT JOIN knowledge_bases k ON k.space_id=s.id WHERE s.owner_id=? AND k.space_id IS NULL", userID)
		if err == nil {
			defer rows.Close()
			for rows.Next() {
				var id string
				if rows.Scan(&id) == nil {
					scopes = append(scopes, id)
				}
			}
		}
		return scopes
	}
	if strings.HasPrefix(subject, "kb:") {
		return []string{strings.TrimPrefix(subject, "kb:")}
	}
	return nil
}

func (s *Store) quotaLimitQ(q querier, subject string) (limit int64, source string) {
	personalDef, teamDef, _ := s.quotaDefaultsQ(q)
	if strings.HasPrefix(subject, "user:") {
		var custom sql.NullInt64
		_ = q.QueryRow("SELECT storage_limit FROM users WHERE id=?", strings.TrimPrefix(subject, "user:")).Scan(&custom)
		if custom.Valid && custom.Int64 > 0 {
			return custom.Int64, "custom"
		}
		return personalDef, "default"
	}
	var custom sql.NullInt64
	_ = q.QueryRow("SELECT storage_limit FROM knowledge_bases WHERE space_id=?", strings.TrimPrefix(subject, "kb:")).Scan(&custom)
	if custom.Valid && custom.Int64 > 0 {
		return custom.Int64, "custom"
	}
	return teamDef, "default"
}

func (s *Store) quotaQ(q querier, subject string) QuotaDetail {
	scopes := s.scopesOfSubjectQ(q, subject)
	var used int64
	if len(scopes) > 0 {
		inClause, args := db.InPlaceholders(scopes)
		var recBytes, fileBytes int64
		_ = q.QueryRow("SELECT COALESCE(SUM(records_bytes),0) FROM scope_usage WHERE scope IN ("+inClause+")", args...).Scan(&recBytes)
		_ = q.QueryRow("SELECT COALESCE(SUM(n),0) FROM (SELECT MIN(size) AS n FROM files WHERE scope IN ("+inClause+") GROUP BY hash)", args...).Scan(&fileBytes)
		used = recBytes + fileBytes
	}
	limit, source := s.quotaLimitQ(q, subject)
	over := used - limit
	if over < 0 {
		over = 0
	}
	return QuotaDetail{Used: used, Limit: limit, Source: source, Over: over}
}

func (s *Store) Quota(subject string) QuotaDetail {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.quotaQ(s.DB, subject)
}

func (s *Store) QuotaQ(q Querier, subject string) QuotaDetail { return s.quotaQ(q, subject) }

func (s *Store) QuotaDefaultsQ(q Querier) (personalBytes, teamBytes, teamCreation int64) {
	return s.quotaDefaultsQ(q)
}

func (s *Store) QuotaLimitQ(q Querier, subject string) (int64, string) {
	return s.quotaLimitQ(q, subject)
}

func (s *Store) TeamQuota(userID string) (count, limit int64, source string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	_ = s.DB.QueryRow("SELECT COUNT(*) FROM knowledge_bases k JOIN spaces s ON s.id=k.space_id WHERE s.owner_id=?", userID).Scan(&count)
	var custom sql.NullInt64
	_ = s.DB.QueryRow("SELECT team_creation_limit FROM users WHERE id=?", userID).Scan(&custom)
	if custom.Valid && custom.Int64 >= 0 {
		return count, custom.Int64, "custom"
	}
	_, _, def := s.quotaDefaultsQ(s.DB)
	return count, def, "default"
}

func (s *Store) usageAllTx(q querier) map[string]int64 {
	usage := make(map[string]int64)
	scopeToSub := make(map[string]string)

	if rows, err := q.Query("SELECT id FROM users"); err == nil {
		for rows.Next() {
			var uid string
			if rows.Scan(&uid) == nil {
				sub := "user:" + uid
				usage[sub] = 0
				scopeToSub[sub] = sub
				scopeToSub["avatar:"+uid] = sub
			}
		}
		rows.Close()
	}
	if rows, err := q.Query("SELECT s.id, s.owner_id FROM spaces s LEFT JOIN knowledge_bases k ON k.space_id=s.id WHERE k.space_id IS NULL"); err == nil {
		for rows.Next() {
			var sid, oid string
			if rows.Scan(&sid, &oid) == nil {
				scopeToSub[sid] = "user:" + oid
			}
		}
		rows.Close()
	}
	if rows, err := q.Query("SELECT space_id FROM knowledge_bases"); err == nil {
		for rows.Next() {
			var sid string
			if rows.Scan(&sid) == nil {
				sub := "kb:" + sid
				usage[sub] = 0
				scopeToSub[sid] = sub
			}
		}
		rows.Close()
	}
	if rows, err := q.Query("SELECT scope, records_bytes FROM scope_usage"); err == nil {
		for rows.Next() {
			var sc string
			var b int64
			if rows.Scan(&sc, &b) == nil {
				if sub, ok := scopeToSub[sc]; ok {
					usage[sub] += b
				}
			}
		}
		rows.Close()
	}
	// Content-hash deduplicated file bytes per subject.
	seenHash := make(map[string]struct{})
	if rows, err := q.Query("SELECT scope, hash, size FROM files"); err == nil {
		for rows.Next() {
			var sc, h string
			var sz int64
			if rows.Scan(&sc, &h, &sz) == nil {
				if sub, ok := scopeToSub[sc]; ok {
					k := sub + "\x00" + h
					if _, dup := seenHash[k]; !dup {
						seenHash[k] = struct{}{}
						usage[sub] += sz
					}
				}
			}
		}
		rows.Close()
	}
	return usage
}

func (s *Store) enforceQuotaAfterTx(tx *sql.Tx, before map[string]int64) error {
	after := s.usageAllTx(tx)
	for subject, nowUsed := range after {
		prevUsed := before[subject]
		if nowUsed <= prevUsed {
			continue // UC-16: deletions or non-growing writes always succeed even when over quota
		}
		limit, _ := s.quotaLimitQ(tx, subject)
		if nowUsed > limit {
			err := httpx.Fail(413, "存储空间已超出上限，请清理后再试。", "quota_exceeded")
			err.Quota = map[string]any{"subject": subject, "used": nowUsed, "limit": limit}
			return err
		}
	}
	return nil
}
