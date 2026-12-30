package workspace

import (
	"net/http"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

type adminPeriod struct {
	now    time.Time
	days   []row
	byDate map[string]row
}

func adminWindow(days int) (*adminPeriod, error) {
	zone, err := adminTimezone()
	if err != nil {
		return nil, err
	}
	p := &adminPeriod{now: time.Now().In(zone), byDate: map[string]row{}}
	// Calendar arithmetic keeps one point per local date across DST changes.
	for i := days - 1; i >= 0; i-- {
		day := p.now.AddDate(0, 0, -i).Format(time.DateOnly)
		point := row{"day": day, "dauTotal": int64(0), "dauWeb": int64(0), "dauAgent": int64(0),
			"newUsers": 0, "pagesCreated": 0, "memosCreated": 0, "todosCreated": 0, "chatMessages": 0}
		p.days = append(p.days, point)
		p.byDate[day] = point
	}
	return p, nil
}

func (p *adminPeriod) since(days int) string {
	return httpx.FormatMillisISO(p.now.Add(-time.Duration(days) * 24 * time.Hour).UnixMilli())
}

func (p *adminPeriod) increment(ts, field string) {
	if ts == "" {
		return
	}
	t, err := time.Parse(time.RFC3339Nano, ts)
	if err != nil {
		return
	}
	if point := p.byDate[t.In(p.now.Location()).Format(time.DateOnly)]; point != nil {
		point[field] = point[field].(int) + 1
	}
}

func (p *adminPeriod) activity(q store.Querier) error {
	rows, err := adminRows(q, `SELECT day,count(*) dauTotal,count(*) FILTER(WHERE web_hits>0) dauWeb,
  count(*) FILTER(WHERE agent_hits>0) dauAgent FROM user_daily_activity WHERE day>=? GROUP BY day`, p.days[0]["day"])
	if err != nil {
		return err
	}
	for _, item := range rows {
		if point := p.byDate[item["day"].(string)]; point != nil {
			point["dauTotal"], point["dauWeb"], point["dauAgent"] = item["dauTotal"], item["dauWeb"], item["dauAgent"]
		}
	}
	return nil
}

func (p *adminPeriod) people(q store.Querier) (row, error) {
	summary, err := adminOne(q, `SELECT count(*) total,count(*) FILTER(WHERE last_active_at>=?1) active7d,
  count(*) FILTER(WHERE last_active_at>=?2) active30d,
  count(*) FILTER(WHERE coalesce(last_active_at,'')<?2 AND disabled=0) dormant30d,
  count(*) FILTER(WHERE disabled=1) disabledCount,count(*) FILTER(WHERE site_role='admin') admins,
  count(g.user_id) githubBound,count(*) FILTER(WHERE g.user_id IS NULL AND password!='') passwordOnly
  FROM users u LEFT JOIN oauth_identities g ON g.user_id=u.id AND g.provider='github'`, p.since(7), p.since(30))
	if err != nil {
		return nil, err
	}
	summary["disabled"] = summary["disabledCount"]
	delete(summary, "disabledCount")
	return summary, p.countCreated(q, "users", "newUsers")
}

func (p *adminPeriod) countCreated(q store.Querier, table, field string) error {
	rs, err := q.Query("SELECT created_at FROM "+table+" WHERE created_at>=?", p.since(len(p.days)+1))
	if err != nil {
		return err
	}
	defer rs.Close()
	for rs.Next() {
		var ts string
		if err = rs.Scan(&ts); err != nil {
			return err
		}
		p.increment(ts, field)
	}
	return rs.Err()
}

// Stream only page metadata. No full document or chat text is needed here.
func (p *adminPeriod) content(q store.Querier, analytics bool) (row, error) {
	stats, err := adminOne(q, `SELECT (SELECT count(*) FROM shares) shares,(SELECT count(*) FROM page_messages) chatMessages`)
	if err != nil {
		return nil, err
	}
	if analytics {
		if err = p.countCreated(q, "page_messages", "chatMessages"); err != nil {
			return nil, err
		}
	}
	for _, k := range []string{"documents", "databases", "apps", "memos", "todosActive", "todosCompleted", "shelved", "trashed"} {
		stats[k] = 0
	}
	rs, err := q.Query(`SELECT coalesce(json_extract(value,'$.kind'),'document'),
  coalesce(json_extract(value,'$.archived'),0),coalesce(json_extract(value,'$.shelved'),0),
  coalesce(json_extract(value,'$.completed_at'),'')!='',coalesce(json_extract(value,'$.created_at'),'')
  FROM records WHERE collection='pages' AND NOT coalesce(json_extract(value,'$.purging'),0)`)
	if err != nil {
		return nil, err
	}
	defer rs.Close()
	for rs.Next() {
		var kind, created string
		var trash, shelved, done bool
		if err := rs.Scan(&kind, &trash, &shelved, &done, &created); err != nil {
			return nil, err
		}
		if trash {
			stats["trashed"] = stats["trashed"].(int) + 1
			continue
		}
		if shelved {
			stats["shelved"] = stats["shelved"].(int) + 1
		}
		category, counter := "documents", "pagesCreated"
		switch kind {
		case "database":
			category = "databases"
		case "app":
			category = "apps"
		case "memo":
			category, counter = "memos", "memosCreated"
		case "todo":
			category, counter = "todosActive", "todosCreated"
			if done {
				category = "todosCompleted"
			}
		}
		stats[category] = stats[category].(int) + 1
		if analytics {
			p.increment(created, counter)
		}
	}
	return stats, rs.Err()
}

func (p *adminPeriod) agents(q store.Querier, analytics bool) (row, error) {
	summary, err := adminOne(q, `SELECT count(*) totalTokens,count(*) FILTER(WHERE last_used_at>=?) active7dTokens,
 (SELECT count(*) FROM oauth_clients) mcpClients,(SELECT count(*) FROM oauth_grants) mcpGrants,
 count(*) FILTER(WHERE webhook_enabled=1) webhooksEnabled,
 count(*) FILTER(WHERE coalesce(webhook_paused_reason,'')!='') webhooksPaused FROM tokens`, p.since(7))
	if err != nil || !analytics {
		return summary, err
	}
	summary["deliveriesWindow"], err = adminOne(q, `SELECT count(*) total,count(*) FILTER(WHERE status='delivered') delivered,
 count(*) FILTER(WHERE status IN ('failed','cancelled')) failed,
 count(*) FILTER(WHERE status NOT IN ('failed','cancelled','delivered')) pending
 FROM webhook_deliveries WHERE created_at>=?`, p.since(len(p.days)))
	if err != nil {
		return nil, err
	}
	summary["topTokens"], err = adminRows(q, `SELECT t.id,coalesce(nullif(t.display_name,''),t.name) name,t.user_id userId,
 coalesce(nullif(u.display_name,''),u.handle)||' (@'||u.handle||')' userLabel,t.access,
 g.token_id IS NOT NULL isMcp,t.last_used_at lastUsedAt,t.webhook_enabled webhookEnabled,
 t.webhook_paused_reason webhookPausedReason,t.webhook_fail_count webhookFailCount
 FROM tokens t JOIN users u ON u.id=t.user_id LEFT JOIN oauth_grants g ON g.token_id=t.id
 ORDER BY coalesce(t.last_used_at,t.created_at) DESC LIMIT 10`)
	return summary, err
}

func (s *Service) adminAnalytics(w http.ResponseWriter, r *http.Request, _ store.Actor) error {
	days := 30
	switch r.URL.Query().Get("days") {
	case "7":
		days = 7
	case "90":
		days = 90
	}
	p, err := adminWindow(days)
	if err != nil {
		return err
	}
	q := s.Store.DB
	if err = p.activity(q); err != nil {
		return err
	}
	users, err := p.people(q)
	if err != nil {
		return err
	}
	content, err := p.content(q, true)
	if err != nil {
		return err
	}
	agents, err := p.agents(q, true)
	if err != nil {
		return err
	}
	storage, err := s.adminStorage()
	if err != nil {
		return err
	}
	return adminRespond(w, row{"days": days, "timezone": p.now.Location().String(), "activitySeries": p.days,
		"userBreakdown": users, "contentBreakdown": content, "agentEcosystem": agents, "storageBreakdown": storage}, nil)
}

func (s *Service) adminOverview(w http.ResponseWriter, r *http.Request, _ store.Actor) error {
	p, err := adminWindow(30)
	if err != nil {
		return err
	}
	q := s.Store.DB
	users, err := p.people(q)
	if err != nil {
		return err
	}
	teams, err := adminOne(q, `SELECT count(*) FILTER(WHERE archived=0) active,count(*) FILTER(WHERE archived=1) archivedCount FROM knowledge_bases`)
	if err != nil {
		return err
	}
	active, err := adminOne(q, `SELECT count(DISTINCT user_id) FILTER(WHERE day=?) dau,count(DISTINCT user_id) FILTER(WHERE day>=?) wau,
 count(DISTINCT user_id) mau FROM user_daily_activity WHERE day>=?`, p.days[29]["day"], p.days[23]["day"], p.days[0]["day"])
	if err != nil {
		return err
	}
	online := s.adminOnline()
	active["disabled"], active["onlineNow"], active["connections"] = users["disabled"], online.OnlineUsers, online.Connections
	pending, err := adminOne(q, `SELECT (SELECT count(*) FROM agent_auth_requests WHERE status='pending' AND expires>?1) agentAuth,
 (SELECT count(*) FROM share_join_requests WHERE status='pending' AND expires>?1) shareJoin`, p.now.UnixMilli())
	if err != nil {
		return err
	}
	content, err := p.content(q, false)
	if err != nil {
		return err
	}
	content["pages"] = content["documents"]
	content["todos"] = content["todosActive"].(int) + content["todosCompleted"].(int)
	for _, key := range []string{"documents", "todosActive", "todosCompleted", "trashed", "shelved"} {
		delete(content, key)
	}
	agents, err := p.agents(q, false)
	if err != nil {
		return err
	}
	agents["tokens"], agents["active7d"] = agents["totalTokens"], agents["active7dTokens"]
	for _, key := range []string{"totalTokens", "active7dTokens", "mcpClients"} {
		delete(agents, key)
	}
	quota, over, err := s.adminUsageTotals()
	if err != nil {
		return err
	}
	return adminRespond(w, row{"timezone": p.now.Location().String(), "users": users["total"], "newToday": p.days[29]["newUsers"],
		"teams": row{"active": teams["active"], "archived": teams["archivedCount"]}, "quotaBytes": quota, "disk": s.adminDisk(),
		"over": over, "activeUsers": active, "content": content, "agents": agents, "registrationOpen": s.registrationOpen(), "pendingApprovals": pending}, nil)
}
