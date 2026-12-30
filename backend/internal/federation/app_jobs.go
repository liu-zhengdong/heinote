package federation

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/ot"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

type appMapping struct {
	ItemsPath string            `json:"itemsPath,omitempty"`
	KeyPath   string            `json:"keyPath,omitempty"`
	KeyProp   string            `json:"keyProp,omitempty"`
	TitlePath string            `json:"titlePath,omitempty"`
	Fields    map[string]string `json:"fields"`
	Prune     bool              `json:"pruneMissing"`
}

type appJob struct {
	ID                  string     `json:"id"`
	Name                string     `json:"name"`
	Connection          string     `json:"connectionName"`
	Path                string     `json:"path"`
	Method              string     `json:"method"`
	Body                any        `json:"body"`
	DB                  string     `json:"databaseId"`
	Mapping             appMapping `json:"mapping"`
	Interval            int        `json:"intervalMinutes"`
	Enabled             bool       `json:"enabled"`
	LastRun             *string    `json:"lastRunAt"`
	LastStatus          *string    `json:"lastStatus"`
	LastError           *string    `json:"lastError"`
	LastSummary         *string    `json:"lastSummary"`
	Next                *string    `json:"nextRunAt"`
	Updated             string     `json:"updatedAt"`
	appID, scope, owner string
}

func (j *appJob) parse(input row, creating bool) error {
	if obj, set := input["mapping"]; set || creating {
		mapping, ok := obj.(row)
		if !ok {
			return badInput()
		}
		j.Mapping = appMapping{Fields: map[string]string{}}
		if err := appDecode(mapping, &j.Mapping, "itemsPath", "keyPath", "keyProp", "titlePath", "fields", "pruneMissing"); err != nil {
			return err
		}
		m := j.Mapping
		if ot.UTF16Len(m.ItemsPath) > 256 || ot.UTF16Len(m.KeyPath) > 256 || ot.UTF16Len(m.KeyProp) > 128 || ot.UTF16Len(m.TitlePath) > 256 || len(m.Fields) > 50 {
			return badInput()
		}
		for k, v := range m.Fields {
			if k == "" || v == "" || ot.UTF16Len(k) > 128 || ot.UTF16Len(v) > 256 {
				return badInput()
			}
		}
		delete(input, "mapping")
	}
	if err := appDecode(input, j, "name", "connectionName", "path", "method", "body", "databaseId", "intervalMinutes", "enabled"); err != nil {
		return err
	}
	j.Name = strings.TrimSpace(j.Name)
	if j.Name == "" || ot.UTF16Len(j.Name) > 120 || !appConnectionName.MatchString(j.Connection) || ot.UTF16Len(j.Path) > 2048 ||
		(j.Method != "GET" && j.Method != "POST") || !validAppBody(j.Body, 200000) || j.DB == "" || ot.UTF16Len(j.DB) > 256 || j.Interval < 1 || j.Interval > 1440 {
		return badInput()
	}
	return nil
}

const appSelectJob = `SELECT id,app_page_id,scope,name,connection_name,path,method,body_json,database_id,mapping_json,interval_minutes,enabled,owner_user_id,last_run_at,last_status,last_error,last_summary,next_run_at,updated_at FROM app_sync_jobs WHERE `

func readAppJob(sc interface{ Scan(...any) error }) (appJob, error) {
	var j appJob
	var mapping string
	var body *string
	err := sc.Scan(&j.ID, &j.appID, &j.scope, &j.Name, &j.Connection, &j.Path, &j.Method, &body, &j.DB, &mapping, &j.Interval, &j.Enabled, &j.owner, &j.LastRun, &j.LastStatus, &j.LastError, &j.LastSummary, &j.Next, &j.Updated)
	if err == sql.ErrNoRows {
		return j, httpx.Fail(404, "定时同步任务不存在。", "not_found")
	}
	if err != nil {
		return j, err
	}
	if body != nil && json.Unmarshal([]byte(*body), &j.Body) != nil {
		j.Body = *body
	}
	err = json.Unmarshal([]byte(mapping), &j.Mapping)
	return j, err
}

func (t appTarget) job(q store.Querier, id string) (appJob, error) {
	return readAppJob(q.QueryRow(appSelectJob+"id=? AND app_page_id=? AND scope=?", id, t.id, t.scope))
}

func (s *Service) loadAppJobs(condition string, args ...any) ([]appJob, error) {
	rs, err := s.Store.DB.Query(appSelectJob+condition, args...)
	if err != nil {
		return nil, err
	}
	defer rs.Close()
	list := []appJob{}
	for rs.Next() {
		j, err := readAppJob(rs)
		if err != nil {
			return nil, err
		}
		list = append(list, j)
	}
	return list, rs.Err()
}

func (s *Service) appJobs(w http.ResponseWriter, _ *http.Request, t appTarget) error {
	list, err := s.loadAppJobs("app_page_id=? AND scope=? ORDER BY created_at", t.id, t.scope)
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, row{"jobs": list})
	return nil
}

func (s *Service) saveAppJob(w http.ResponseWriter, r *http.Request, t appTarget) error {
	input, err := appInput(r)
	if err != nil {
		return err
	}
	private := s.appPrivateNet()
	var j appJob
	status := 200
	creating := r.Method == "POST"
	err = s.appWrite(t, func(tx *sql.Tx) error {
		if creating {
			var count int
			if err := tx.QueryRow("SELECT count(*) FROM app_sync_jobs WHERE app_page_id=? AND scope=?", t.id, t.scope).Scan(&count); err != nil {
				return err
			}
			if count >= 20 {
				return httpx.Fail(400, "单个小应用最多配置 20 个定时同步任务。", "limit_exceeded")
			}
			j = appJob{ID: httpx.NewUUID(), Method: "GET", Enabled: true, Interval: 5, appID: t.id, scope: t.scope, owner: t.actor.User.ID}
			status = 201
		} else {
			j, err = t.job(tx, r.PathValue("jobId"))
			if err != nil {
				return err
			}
		}
		if err := j.parse(input, creating); err != nil {
			return err
		}
		conn, err := t.connection(tx, j.Connection)
		if err == sql.ErrNoRows {
			return httpx.Fail(400, "连接不存在，请先创建连接。", "bad_request")
		}
		if err != nil {
			return err
		}
		base, err := appValidateURL(conn.BaseURL, private)
		if err != nil {
			return err
		}
		if _, err = appRelative(base, j.Path); err != nil {
			return err
		}
		if _, err = s.appJobDB(tx, t.actor, j); err != nil {
			return err
		}
		now := s.Now()
		j.Updated = httpx.FormatMillisISO(now.UnixMilli())
		j.Next = nil
		if j.Enabled {
			next := j.nextRun(now)
			j.Next = &next
		}
		var body any
		if raw, ok := j.Body.(string); ok {
			body = raw
		} else if j.Body != nil {
			raw, _ := json.Marshal(j.Body)
			body = string(raw)
		}
		mp, _ := json.Marshal(j.Mapping)
		_, err = tx.Exec(`INSERT INTO app_sync_jobs
 (id,app_page_id,scope,name,connection_name,path,method,body_json,database_id,mapping_json,interval_minutes,enabled,owner_user_id,next_run_at,created_at,updated_at)
 VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,connection_name=excluded.connection_name,path=excluded.path,method=excluded.method,
 body_json=excluded.body_json,database_id=excluded.database_id,mapping_json=excluded.mapping_json,interval_minutes=excluded.interval_minutes,enabled=excluded.enabled,next_run_at=excluded.next_run_at,updated_at=excluded.updated_at`,
			j.ID, t.id, t.scope, j.Name, j.Connection, j.Path, j.Method, body, j.DB, string(mp), j.Interval, j.Enabled, j.owner, j.Next, j.Updated, j.Updated)
		return err
	})
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, status, row{"job": j})
	return nil
}

func (j appJob) nextRun(now time.Time) string {
	return httpx.FormatMillisISO(now.Add(time.Duration(j.Interval) * time.Minute).UnixMilli())
}

func (s *Service) deleteAppJob(w http.ResponseWriter, r *http.Request, t appTarget) error {
	id := r.PathValue("jobId")
	err := s.appWrite(t, func(tx *sql.Tx) error {
		result, err := tx.Exec("DELETE FROM app_sync_jobs WHERE id=? AND app_page_id=? AND scope=?", id, t.id, t.scope)
		if err != nil {
			return err
		}
		if n, err := result.RowsAffected(); err != nil {
			return err
		} else if n == 0 {
			return httpx.Fail(404, "定时同步任务不存在。", "not_found")
		}
		return nil
	})
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, row{"ok": true, "deleted": id})
	return nil
}

func (s *Service) triggerAppJob(w http.ResponseWriter, r *http.Request, t appTarget) error {
	j, err := t.job(s.Store.DB, r.PathValue("jobId"))
	if err != nil {
		return err
	}
	out, err := s.executeAppJob(r.Context(), j, &t.actor)
	if err != nil {
		return err
	}
	current, err := t.job(s.Store.DB, j.ID)
	if err != nil {
		return err
	}
	out["job"] = current
	httpx.WriteJSON(w, 200, out)
	return nil
}

func (s *Service) executeAppJob(ctx context.Context, j appJob, who *store.Actor) (row, error) {
	s.appMu.Lock()
	if s.appRunning[j.ID] {
		s.appMu.Unlock()
		return row{"status": "ok", "summary": "任务正在执行中，已跳过重叠触发。", "error": nil}, nil
	}
	s.appRunning[j.ID] = true
	s.appMu.Unlock()
	defer func() { s.appMu.Lock(); delete(s.appRunning, j.ID); s.appMu.Unlock() }()
	summary, err := s.syncAppJob(ctx, j, who)
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	var message any
	status := "ok"
	if err != nil {
		status = "error"
		var api *httpx.APIError
		if errors.As(err, &api) {
			message = api.Message
		} else {
			message = "定时任务未能完成。"
		}
	}
	now := s.Now()
	stamp := httpx.FormatMillisISO(now.UnixMilli())
	_, err = s.Store.DB.Exec(`UPDATE app_sync_jobs SET last_run_at=?,last_status=?,last_error=?,
 last_summary=CASE WHEN ?='ok' THEN ? ELSE last_summary END,next_run_at=?,updated_at=? WHERE id=? AND updated_at=?`, stamp, status, message, status, summary, j.nextRun(now), stamp, j.ID, j.Updated)
	return row{"status": status, "summary": summary, "error": message}, err
}

func (s *Service) runApps(ctx context.Context) {
	tick := s.AppConfig.TickInterval
	if tick <= 0 {
		tick = 30 * time.Second
	}
	timer := time.NewTicker(tick)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
			due, err := s.loadAppJobs("enabled=1 AND (next_run_at IS NULL OR next_run_at<=?) ORDER BY next_run_at LIMIT 10", httpx.FormatMillisISO(s.Now().UnixMilli()))
			if err != nil {
				log.Printf("federation: app scheduler: %v", err)
				continue
			}
			var wg sync.WaitGroup
			for _, j := range due {
				wg.Go(func() {
					if _, err := s.executeAppJob(ctx, j, nil); err != nil && ctx.Err() == nil {
						log.Printf("federation: app job: %v", err)
					}
				})
			}
			wg.Wait()
		}
	}
}
