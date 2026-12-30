package workspace

import (
	"net/http"
	"net/url"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

// A share is charged to its owner. A knowledge base has a quota of its own.
// Aggregate by subject and hash in SQL so lists don't issue per-user queries.
const adminScopes = `WITH scopes(scope,kind,id) AS (
 SELECT 'user:'||id,'user',id FROM users
 UNION ALL SELECT 'avatar:'||id,'user',id FROM users
 UNION ALL SELECT s.id, CASE WHEN k.space_id IS NULL THEN 'user' ELSE 'kb' END,
   coalesce(k.space_id,s.owner_id) FROM spaces s LEFT JOIN knowledge_bases k ON k.space_id=s.id
)`

const adminUsage = adminScopes + `,
 tracked AS (
 SELECT kind,id,sum(records_bytes) n FROM scopes JOIN scope_usage USING(scope) GROUP BY kind,id
 ), hashes AS (
 SELECT kind,id,hash,min(size) n FROM scopes JOIN files USING(scope) GROUP BY kind,id,hash
 ), blobs AS (
 SELECT kind,id,sum(n) n FROM hashes GROUP BY kind,id
 ), subjects(kind,id,name,label,custom,defaultLimit) AS (
 SELECT 'user',id,display_name,coalesce(nullif(display_name,''),handle)||' (@'||handle||')',storage_limit,?1 FROM users
 UNION ALL SELECT 'kb',s.id,s.name,s.name,k.storage_limit,?2 FROM spaces s JOIN knowledge_bases k ON s.id=k.space_id
 ), usage AS (
 SELECT kind,id,name,label,coalesce(t.n,0)+coalesce(b.n,0) used,
 coalesce(custom,defaultLimit) cap, CASE WHEN custom IS NULL THEN 'default' ELSE 'custom' END source
 FROM subjects LEFT JOIN tracked t USING(kind,id) LEFT JOIN blobs b USING(kind,id)
 )`

const adminStats = adminUsage + `,
 pages AS (
 SELECT s.kind,s.id,coalesce(json_extract(value,'$.kind'),'document') pageKind,
 NOT (coalesce(json_extract(value,'$.archived'),0) OR coalesce(json_extract(value,'$.purging'),0)) visible,
 coalesce(json_extract(value,'$.updated_at'),json_extract(value,'$.created_at')) updated
 FROM scopes s JOIN records r USING(scope) WHERE collection='pages'
 ), counts AS (
 SELECT kind,id,count(*) FILTER (WHERE visible AND (kind='kb' OR pageKind NOT IN ('memo','todo'))) pageCount,
 count(*) FILTER (WHERE visible AND pageKind='memo') memoCount,
 count(*) FILTER (WHERE visible AND pageKind='todo') todoCount,max(updated) lastActivityAt
 FROM pages GROUP BY kind,id
 ), attachments AS (
 SELECT kind,id,count(*) fileCount FROM scopes JOIN files USING(scope) WHERE scope NOT LIKE 'avatar:%' GROUP BY kind,id
 )`

const adminStorageFields = `coalesce(c.pageCount,0) pageCount,coalesce(f.fileCount,0) fileCount,
 x.used storageBytes,x.cap storageLimit,x.source storageSource,max(0,x.used-x.cap) storageOver`

const adminAccountFields = `u.handle,u.display_name displayName,u.disabled,av.path avatarPath,g.provider_user_id githubId`
const adminAccountJoins = ` LEFT JOIN avatars av ON av.user_id=u.id LEFT JOIN oauth_identities g ON g.user_id=u.id AND g.provider='github' `

const adminListUsers = adminStats + `,
 sessionsByUser AS (SELECT user_id,count(*) n FROM sessions WHERE token_id IS NULL AND expires>?3 GROUP BY user_id),
 tokensByUser AS (SELECT user_id,count(*) n FROM tokens GROUP BY user_id),
 teamsByUser AS (SELECT s.owner_id,count(*) n FROM spaces s JOIN knowledge_bases k ON s.id=k.space_id GROUP BY s.owner_id)
 SELECT u.id,` + adminAccountFields + `,u.site_role siteRole,u.created_at createdAt,
 u.disabled_at disabledAt,u.last_login_at lastLoginAt,u.last_active_at lastActiveAt,
 u.password!='' hasPassword,g.login IS NOT NULL hasGithub,g.login githubLogin,
 coalesce(se.n,0) activeSessions,coalesce(t.n,0) tokenCount,coalesce(c.memoCount,0) memoCount,
 coalesce(c.todoCount,0) todoCount,coalesce(k.n,0) teamCount,coalesce(u.team_creation_limit,?4) teamLimit,
 CASE WHEN u.team_creation_limit IS NULL THEN 'default' ELSE 'custom' END teamLimitSource,
 ` + adminStorageFields + `
 FROM usage x LEFT JOIN counts c USING(kind,id) LEFT JOIN attachments f USING(kind,id)
 JOIN users u ON x.id=u.id ` + adminAccountJoins + `
 LEFT JOIN sessionsByUser se ON se.user_id=u.id LEFT JOIN tokensByUser t ON t.user_id=u.id
 LEFT JOIN teamsByUser k ON k.owner_id=u.id WHERE x.kind='user' AND (?5='' OR u.id=?5) ORDER BY u.handle`

const adminListTeams = adminStats + `
 SELECT s.id spaceId,s.name,k.description,s.owner_id ownerId,u.handle ownerHandle,u.display_name ownerName,
 (SELECT count(*) FROM members m WHERE m.space_id=s.id) memberCount,k.archived,k.created_at createdAt,
 c.lastActivityAt,` + adminStorageFields + `
 FROM usage x LEFT JOIN counts c USING(kind,id) LEFT JOIN attachments f USING(kind,id)
 JOIN spaces s ON s.id=x.id JOIN knowledge_bases k ON k.space_id=s.id JOIN users u ON u.id=s.owner_id
 WHERE x.kind='kb' AND (?3='' OR s.id=?3) ORDER BY s.name`

func adminAvatars(items []row, idKey string) {
	for _, v := range items {
		var avatar any
		if path, _ := v["avatarPath"].(string); path != "" {
			avatar = "/api/account/avatars/" + url.PathEscape(v[idKey].(string)) + "/" + url.PathEscape(path)
		} else if github, _ := v["githubId"].(string); github != "" {
			avatar = "https://avatars.githubusercontent.com/u/" + url.QueryEscape(github) + "?s=96"
		}
		v["avatarUrl"] = avatar
		delete(v, "avatarPath")
		delete(v, "githubId")
	}
}

func (s *Service) adminList(q store.Querier, team bool, id string) ([]row, error) {
	personal, kb, creation := s.Store.QuotaDefaultsQ(q)
	if team {
		return adminRows(q, adminListTeams, personal, kb, id)
	}
	items, err := adminRows(q, adminListUsers, personal, kb, time.Now().UnixMilli(), creation, id)
	adminAvatars(items, "id")
	return items, err
}

func (s *Service) adminItem(q store.Querier, team bool, id string) (row, error) {
	list, err := s.adminList(q, team, id)
	if err != nil {
		return nil, err
	}
	if len(list) == 0 {
		if team {
			return nil, httpx.Fail(404, "知识库不存在。", "not_found")
		}
		return nil, httpx.Fail(404, "用户不存在。", "not_found")
	}
	return list[0], nil
}

func (s *Service) adminUsers(w http.ResponseWriter, r *http.Request, _ store.Actor) error {
	users, err := s.adminList(s.Store.DB, false, "")
	return adminRespond(w, users, err)
}
func (s *Service) adminTeams(w http.ResponseWriter, r *http.Request, _ store.Actor) error {
	teams, err := s.adminList(s.Store.DB, true, "")
	return adminRespond(w, teams, err)
}

const adminAssetsSQL = adminScopes + `,
 selected AS (SELECT scope FROM scopes WHERE kind=?1 AND id=?2 AND scope NOT LIKE 'avatar:%'),
 pages AS (
 SELECT coalesce(json_extract(value,'$.kind'),'document') category,
 coalesce(json_extract(value,'$.archived'),0) trash,json_extract(value,'$.completed_at') completed
 FROM records JOIN selected USING(scope) WHERE collection='pages' AND NOT coalesce(json_extract(value,'$.purging'),0)
 )
 SELECT count(*) FILTER (WHERE NOT trash AND category NOT IN ('database','app') AND (?1='kb' OR category NOT IN ('memo','todo'))) documents,
 count(*) FILTER (WHERE NOT trash AND category='database') databases,
 count(*) FILTER (WHERE NOT trash AND category='app') apps,
 count(*) FILTER (WHERE NOT trash AND category='memo') memos,
 count(*) FILTER (WHERE NOT trash AND category='todo' AND coalesce(completed,'')='') todosActive,
 count(*) FILTER (WHERE NOT trash AND category='todo' AND coalesce(completed,'')!='') todosCompleted,
 count(*) FILTER (WHERE trash) trashed,
 (SELECT count(*) FROM shares WHERE CASE WHEN ?1='user' THEN user_id ELSE scope END=?2) shares,
 (SELECT count(*) FROM files JOIN selected USING(scope)) files,
 (SELECT coalesce(sum(size),0) FROM files JOIN selected USING(scope)) fileBytes FROM pages`

func (s *Service) adminUserDetail(w http.ResponseWriter, r *http.Request, _ store.Actor) error {
	id := r.PathValue("id")
	q := s.Store.DB
	user, err := s.adminItem(q, false, id)
	if err != nil {
		return err
	}
	assets, err := adminOne(q, adminAssetsSQL, "user", id)
	if err != nil {
		return err
	}
	teams, err := adminRows(q, `SELECT s.id spaceId,s.name,m.role,k.archived,k.created_at createdAt FROM members m
 JOIN spaces s ON s.id=m.space_id JOIN knowledge_bases k ON k.space_id=s.id WHERE m.user_id=? ORDER BY s.name`, id)
	if err != nil {
		return err
	}
	sessions, err := adminRows(q, `SELECT created_at createdAt,last_seen_at lastSeenAt,
 strftime('%Y-%m-%dT%H:%M:%fZ',expires/1000.0,'unixepoch') expiresAt,coalesce(user_agent,'') userAgent
 FROM sessions WHERE user_id=? AND expires>? AND token_id IS NULL ORDER BY coalesce(last_seen_at,created_at) DESC,expires DESC LIMIT 20`, id, time.Now().UnixMilli())
	if err != nil {
		return err
	}
	tokens, err := adminRows(q, `SELECT t.id,t.name,coalesce(t.display_name,t.name) displayName,t.access,t.created_at createdAt,
 t.last_used_at lastUsedAt,g.token_id IS NOT NULL isMcp,t.webhook_enabled webhookEnabled,
 t.webhook_paused_reason webhookPausedReason,t.webhook_last_status webhookLastStatus
 FROM tokens t LEFT JOIN oauth_grants g ON g.token_id=t.id WHERE t.user_id=? ORDER BY coalesce(t.last_used_at,t.created_at) DESC`, id)
	if err != nil {
		return err
	}
	logins, err := adminRows(q, `SELECT id,method,ip,user_agent userAgent,created_at createdAt FROM login_events
 WHERE user_id=? ORDER BY created_at DESC LIMIT 10`, id)
	return adminRespond(w, row{"user": user, "assets": assets, "teams": teams, "sessions": sessions, "tokens": tokens, "recentLogins": logins}, err)
}

func (s *Service) adminTeamDetail(w http.ResponseWriter, r *http.Request, _ store.Actor) error {
	id := r.PathValue("id")
	q := s.Store.DB
	team, err := s.adminItem(q, true, id)
	if err != nil {
		return err
	}
	members, err := adminRows(q, `SELECT u.id userId,`+adminAccountFields+`,m.role FROM members m JOIN users u ON u.id=m.user_id `+
		adminAccountJoins+` WHERE m.space_id=? ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 WHEN 'editor' THEN 2 ELSE 3 END,u.handle`, id)
	if err != nil {
		return err
	}
	adminAvatars(members, "userId")
	assets, err := adminOne(q, adminAssetsSQL, "kb", id)
	if err != nil {
		return err
	}
	delete(assets, "memos")
	delete(assets, "todosActive")
	delete(assets, "todosCompleted")
	var records, messages int64
	err = q.QueryRow(`SELECT coalesce((SELECT records_bytes FROM scope_usage WHERE scope=?),0),
 (SELECT count(*) FROM page_messages WHERE scope=?)`, id, id).Scan(&records, &messages)
	assets["recordsBytes"], assets["chatMessages"] = records, messages
	return adminRespond(w, row{"team": team, "members": members, "assets": assets}, err)
}
