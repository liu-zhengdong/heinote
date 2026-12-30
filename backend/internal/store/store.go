package store

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/avatar"
	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/db"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/search"
)

const (
	GB                       int64 = 1_000_000_000
	DefaultPersonalStorageGB int64 = 5
	DefaultTeamStorageGB     int64 = 10
	DefaultTeamCreationLimit int64 = 5
)

// Querier is satisfied by both *sql.DB and *sql.Tx.
type Querier interface {
	Exec(query string, args ...any) (sql.Result, error)
	Query(query string, args ...any) (*sql.Rows, error)
	QueryRow(query string, args ...any) *sql.Row
}

type querier = Querier

// Store owns the SQLite database, transactions, permissions, records, files, and quotas.
type Store struct {
	mu      sync.Mutex
	DB      *sql.DB
	DataDir string
	DBEpoch string
	Files   *FileStore
	Avatars *avatar.Store
	Collab  *collab.CollaborationStore
	Search  *search.Index

	// QuotaSuspended skips quota enforcement during internal startup tasks.
	QuotaSuspended bool

	// Presence holds ephemeral space presence state (in-memory, same as PresenceHub).
	presenceMu sync.Mutex
	presence   map[string]map[string]presenceEntry
}

type presenceEntry struct {
	UserID   string
	ClientID string
	State    Row
	SeenAt   time.Time
}

// Open opens and initializes notes.sqlite in dataDir (running migrations first).
func Open(dataDir string) (*Store, error) {
	absDir, err := filepath.Abs(dataDir)
	if err != nil {
		return nil, err
	}
	if err := db.MigrateDatabase(absDir); err != nil {
		return nil, err
	}
	sqlDB, err := db.Open(absDir)
	if err != nil {
		return nil, err
	}
	cacheKB := envInt64("SQLITE_CACHE_KB", 65536)
	if cacheKB < 2048 {
		cacheKB = 2048
	} else if cacheKB > 524288 {
		cacheKB = 524288
	}
	if _, err := sqlDB.Exec(fmt.Sprintf("PRAGMA cache_size=-%d;", cacheKB)); err != nil {
		_ = sqlDB.Close()
		return nil, err
	}
	if err := db.InitSchema(sqlDB); err != nil {
		_ = sqlDB.Close()
		return nil, err
	}

	_, _ = sqlDB.Exec("DELETE FROM sessions WHERE expires < ?", time.Now().UnixMilli())

	fs, err := NewFileStore(sqlDB, absDir)
	if err != nil {
		_ = sqlDB.Close()
		return nil, err
	}

	var epoch string
	if err := sqlDB.QueryRow("SELECT value FROM site_settings WHERE key='db_instance_id'").Scan(&epoch); err != nil {
		epoch = httpx.NewUUID()
		_, _ = sqlDB.Exec("INSERT OR IGNORE INTO site_settings(key,value) VALUES('db_instance_id',?)", epoch)
		_ = sqlDB.QueryRow("SELECT value FROM site_settings WHERE key='db_instance_id'").Scan(&epoch)
	}

	st := &Store{
		DB:       sqlDB,
		DataDir:  absDir,
		DBEpoch:  epoch,
		Files:    fs,
		presence: make(map[string]map[string]presenceEntry),
	}
	avStore, err := avatar.NewStore(sqlDB, func(q avatar.Querier, scope, path, contentType string, data []byte) (bool, error) {
		hash, size, err := fs.WriteBlob(bytes.NewReader(data), int64(len(data))+1024)
		if err != nil {
			return false, err
		}
		var existingHash string
		err = q.QueryRow("SELECT hash FROM files WHERE scope=? AND path=?", scope, path).Scan(&existingHash)
		if err == nil {
			if existingHash != hash {
				return false, nil
			}
			return true, nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return false, err
		}
		_, err = q.Exec("INSERT INTO files(scope,path,type,size,hash,created_at) VALUES(?,?,?,?,?,?)",
			scope, path, contentType, size, hash, httpx.NowISO())
		return err == nil, err
	})
	if err != nil {
		_ = sqlDB.Close()
		return nil, err
	}
	st.Avatars = avStore
	st.Collab = collab.NewStore(sqlDB, collab.StoreCallbacks{
		Transaction: st.Transaction,
		Revision:    PageRevision,
		Validate:    validateStrictFields,
	})
	st.Search = search.NewIndex(sqlDB)
	return st, nil
}

func (s *Store) Close() error {
	if s.DB != nil {
		return s.DB.Close()
	}
	return nil
}

// Transaction executes fn inside a serialized BEGIN IMMEDIATE SQLite transaction
// with quota checks before commit, matching server/store.ts Store.transaction.
func (s *Store) Transaction(fn func(tx *sql.Tx) error) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	ctx := context.Background()
	conn, err := s.DB.Conn(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()

	// Use standard BeginTx; with MaxOpenConns(1) and s.mu serialized, transactions are exclusive.
	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return err
	}

	var quotaBase map[string]int64
	if !s.QuotaSuspended {
		quotaBase = s.usageAllTx(tx)
	}

	if err := fn(tx); err != nil {
		_ = tx.Rollback()
		return err
	}
	if !s.QuotaSuspended {
		if err := s.enforceQuotaAfterTx(tx, quotaBase); err != nil {
			_ = tx.Rollback()
			return err
		}
	}
	return tx.Commit()
}

// Read executes a read-only function serialized cleanly against active write transactions.
func (s *Store) WithLock(fn func() error) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return fn()
}

// --- Site settings ---

func (s *Store) GetBoolSetting(key string, fallback bool) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	var val string
	if err := s.DB.QueryRow("SELECT value FROM site_settings WHERE key=?", key).Scan(&val); err != nil {
		return fallback
	}
	return val == "true"
}

func (s *Store) SetBoolSetting(key string, value bool) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	v := "false"
	if value {
		v = "true"
	}
	_, err := s.DB.Exec("INSERT OR REPLACE INTO site_settings(key,value) VALUES(?,?)", key, v)
	return err
}

func (s *Store) HasAnyUsers() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	var exists int
	_ = s.DB.QueryRow("SELECT EXISTS(SELECT 1 FROM users LIMIT 1)").Scan(&exists)
	return exists == 1
}

// --- Users & Avatars ---

func (s *Store) avatarURLQ(q querier, userID string) *string {
	var path string
	if err := q.QueryRow("SELECT path FROM avatars WHERE user_id=?", userID).Scan(&path); err == nil && path != "" {
		// Revision is encoded in the stored filename (e.g. "<sha>.webp").
		u := fmt.Sprintf("/api/account/avatars/%s/%s", url.PathEscape(userID), url.PathEscape(path))
		return &u
	}
	var providerUserID string
	if err := q.QueryRow("SELECT provider_user_id FROM oauth_identities WHERE provider='github' AND user_id=?", userID).Scan(&providerUserID); err == nil && providerUserID != "" {
		u := fmt.Sprintf("https://avatars.githubusercontent.com/u/%s?s=96", url.QueryEscape(providerUserID))
		return &u
	}
	return nil
}

func (s *Store) scanUserQ(q querier, id, handle, displayName, siteRole string, createdAt sql.NullString) User {
	var created *string
	if createdAt.Valid {
		c := createdAt.String
		created = &c
	}
	return User{
		ID:          id,
		Handle:      handle,
		DisplayName: displayName,
		AvatarURL:   s.avatarURLQ(q, id),
		SiteRole:    siteRole,
		CreatedAt:   created,
	}
}

func (s *Store) UserByID(userID string) (*User, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.userByIDQ(s.DB, userID)
}

func (s *Store) userByIDQ(q querier, userID string) (*User, error) {
	var id, handle, displayName, siteRole string
	var createdAt sql.NullString
	err := q.QueryRow("SELECT id, handle, display_name, site_role, created_at FROM users WHERE id=?", userID).
		Scan(&id, &handle, &displayName, &siteRole, &createdAt)
	if err == sql.ErrNoRows {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	u := s.scanUserQ(q, id, handle, displayName, siteRole, createdAt)
	return &u, nil
}

func (s *Store) IsUserDisabled(userID string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	var disabled int
	if err := s.DB.QueryRow("SELECT COALESCE(disabled,0) FROM users WHERE id=?", userID).Scan(&disabled); err != nil {
		return false
	}
	return disabled != 0
}

// --- Sessions & Tokens ---

func (s *Store) ResolveSessionByRawToken(rawToken string) (*User, string) {
	if rawToken == "" {
		return nil, ""
	}
	tokenHash := httpx.SHA256Hex(rawToken)
	s.mu.Lock()
	defer s.mu.Unlock()

	var id, handle, displayName, siteRole string
	var createdAt sql.NullString
	err := s.DB.QueryRow(`
		SELECT u.id, u.handle, u.display_name, u.site_role, u.created_at
		FROM users u JOIN sessions s ON u.id=s.user_id
		WHERE s.hash=? AND s.expires>? AND COALESCE(u.disabled,0)=0
	`, tokenHash, time.Now().UnixMilli()).Scan(&id, &handle, &displayName, &siteRole, &createdAt)
	if err != nil {
		return nil, ""
	}
	u := s.scanUserQ(s.DB, id, handle, displayName, siteRole, createdAt)
	s.touchActivityLocked(u.ID, "web", tokenHash)
	return &u, tokenHash
}

func (s *Store) ResolveBearerActor(rawToken string) (*Actor, error) {
	if rawToken == "" {
		return nil, httpx.Fail(401, "令牌无效或已撤销。", "unauthorized")
	}
	tokenHash := httpx.SHA256Hex(rawToken)
	s.mu.Lock()
	defer s.mu.Unlock()

	var (
		tokenID, userID, name, access                string
		displayName, avatar, allowedScopes, deviceID sql.NullString
		adminRead                                    int
	)
	err := s.DB.QueryRow(`
		SELECT id, user_id, name, display_name, avatar, access, admin_read, allowed_scopes, device_id
		FROM tokens WHERE hash=?
	`, tokenHash).Scan(&tokenID, &userID, &name, &displayName, &avatar, &access, &adminRead, &allowedScopes, &deviceID)
	if err == sql.ErrNoRows {
		return nil, httpx.Fail(401, "令牌无效或已撤销。", "unauthorized")
	}
	if err != nil {
		return nil, err
	}
	var isOAuth int
	_ = s.DB.QueryRow("SELECT EXISTS(SELECT 1 FROM oauth_grants WHERE token_id=?)", tokenID).Scan(&isOAuth)
	if isOAuth == 1 {
		return nil, httpx.Fail(403, "MCP OAuth 令牌仅可访问 /mcp 端点。", "forbidden")
	}
	user, err := s.userByIDQ(s.DB, userID)
	if err != nil || user == nil {
		return nil, httpx.Fail(401, "账号不存在。")
	}
	var disabled int
	_ = s.DB.QueryRow("SELECT COALESCE(disabled,0) FROM users WHERE id=?", user.ID).Scan(&disabled)
	if disabled != 0 {
		return nil, httpx.Fail(403, "此账号已被管理员停用。", "account_disabled")
	}
	_, _ = s.DB.Exec("UPDATE tokens SET last_used_at=? WHERE id=?", httpx.NowISO(), tokenID)
	s.touchActivityLocked(user.ID, "agent", "")

	dn := name
	if displayName.Valid {
		dn = displayName.String
	}
	av := "initial"
	if avatar.Valid && avatar.String != "" {
		av = avatar.String
	}
	if strings.HasPrefix(av, "upload:") {
		av = fmt.Sprintf("/api/tokens/%s/avatar/%s", url.PathEscape(tokenID), url.PathEscape(strings.TrimPrefix(av, "upload:")))
	}
	var scopes []string
	if allowedScopes.Valid && strings.TrimSpace(allowedScopes.String) != "" {
		var parsed []string
		if json.Unmarshal([]byte(allowedScopes.String), &parsed) == nil {
			scopes = parsed
		}
	}
	return &Actor{
		User:               *user,
		TokenID:            tokenID,
		TokenDeviceID:      deviceID.String,
		TokenAccess:        access,
		TokenAdminRead:     adminRead == 1,
		TokenAllowedScopes: scopes,
		DisplayName:        dn,
		Avatar:             av,
	}, nil
}

func (s *Store) RecordLogin(userID, method, ip, userAgent string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := httpx.NowISO()
	_, _ = s.DB.Exec("INSERT INTO login_events(id,user_id,method,ip,user_agent,created_at) VALUES(?,?,?,?,?,?)",
		httpx.NewUUID(), userID, method, ip, userAgent, now)
	_, _ = s.DB.Exec("UPDATE users SET last_login_at=?, last_active_at=? WHERE id=?", now, now, userID)
	s.touchActivityLocked(userID, "web", "")
}

func (s *Store) TouchActivity(userID, kind string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.touchActivityLocked(userID, kind, "")
}

func (s *Store) touchActivityLocked(userID, kind, sessionHash string) {
	now := httpx.NowISO()
	day := now[:10]
	webDelta, agentDelta := 0, 0
	if kind == "agent" {
		agentDelta = 1
	} else {
		webDelta = 1
	}
	_, _ = s.DB.Exec(`
		INSERT INTO user_daily_activity(user_id, day, web_hits, agent_hits, last_at)
		VALUES(?,?,?,?,?)
		ON CONFLICT(user_id, day) DO UPDATE SET
			web_hits = web_hits + excluded.web_hits,
			agent_hits = agent_hits + excluded.agent_hits,
			last_at = excluded.last_at
	`, userID, day, webDelta, agentDelta, now)
	_, _ = s.DB.Exec("UPDATE users SET last_active_at=? WHERE id=?", now, userID)
	if sessionHash != "" {
		_, _ = s.DB.Exec("UPDATE sessions SET last_seen_at=? WHERE hash=?", now, sessionHash)
	}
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
		marks := make([]string, len(scopes))
		args := make([]any, len(scopes))
		for i, sc := range scopes {
			marks[i] = "?"
			args[i] = sc
		}
		inClause := strings.Join(marks, ",")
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
func (s *Store) UserByIDQ(q Querier, userID string) (*User, error) { return s.userByIDQ(q, userID) }
func (s *Store) QuotaQ(q Querier, subject string) QuotaDetail      { return s.quotaQ(q, subject) }
func (s *Store) RecordQ(q Querier, scope, collection, id string) (Row, error) {
	return s.recordQ(q, scope, collection, id)
}
func (s *Store) PutQ(q Querier, scope, collection, id string, val Row) error {
	return s.putQ(q, scope, collection, id, val)
}
func (s *Store) BlocksOfQ(q Querier, scope, pageID string) ([]RecordRow, error) {
	return s.blocksOfQ(q, scope, pageID)
}
func (s *Store) RecordsQ(q Querier, scope, collection string, excludeKinds ...string) ([]RecordRow, error) {
	return s.recordsQ(q, scope, collection, excludeKinds)
}
func (s *Store) PageTrashStateQ(q Querier, scope, pageID string) (archived, purging bool) {
	return s.pageTrashStateQ(q, scope, pageID)
}
func (s *Store) AssertPageLocationQ(q Querier, scope, pageID string, actor *Actor) error {
	return s.assertPageLocationQ(q, scope, pageID, actor)
}
func (s *Store) RecordPageEventQ(q Querier, actor Actor, scope, pageID string, labels, targets []string) {
	s.recordPageEventQ(q, actor, scope, pageID, labels, targets)
	s.pruneEventsQ(q, scope, pageID)
}
func (s *Store) PruneHistoryPageQ(q Querier, scope, pageID string) {
	s.pruneHistoryPageQ(q, scope, pageID)
}
func ValidateStrictFields(collection string, row Row) error {
	return validateStrictFields(collection, row)
}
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

// --- Presence ---

func (s *Store) SetPresence(spaceID, userID, clientID string, state Row) {
	s.presenceMu.Lock()
	defer s.presenceMu.Unlock()
	byClient, ok := s.presence[spaceID]
	if !ok {
		if state == nil {
			return
		}
		byClient = make(map[string]presenceEntry)
		s.presence[spaceID] = byClient
	}
	key := userID + "\x00" + clientID
	if state == nil {
		delete(byClient, key)
		return
	}
	byClient[key] = presenceEntry{UserID: userID, ClientID: clientID, State: state, SeenAt: time.Now()}
}

func (s *Store) ListPresence(spaceID string) []map[string]any {
	s.presenceMu.Lock()
	entries := make([]presenceEntry, 0)
	cutoff := time.Now().Add(-45 * time.Second)
	if byClient, ok := s.presence[spaceID]; ok {
		for k, e := range byClient {
			if e.SeenAt.Before(cutoff) {
				delete(byClient, k)
				continue
			}
			entries = append(entries, e)
		}
	}
	s.presenceMu.Unlock()

	out := make([]map[string]any, 0, len(entries))
	for _, e := range entries {
		user, _ := s.UserByID(e.UserID)
		if user == nil {
			continue
		}
		out = append(out, map[string]any{
			"user":     user.AsPerson(),
			"clientId": e.ClientID,
			"state":    e.State,
		})
	}
	return out
}
