package federation

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"maps"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/ot"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

// AppConfig overrides the live site policy or resolver for embedded deployments.
type AppConfig struct {
	IsPrivateNetAllowed func() bool
	LookupIP            func(ctx context.Context, host string) ([]netip.Addr, error)
	TickInterval        time.Duration
}

type appState struct {
	appMu                                      sync.Mutex
	appCache                                   []appCacheEntry
	appCacheBytes                              int
	appRunning                                 map[string]bool
	appStreams                                 map[string]int
	appStreamCount                             int
	appDone                                    chan struct{}
	appFetchLimit, appReadLimit, appWriteLimit *httpx.BoundedRateLimiter
}

func (s *Service) registerApps(mux *http.ServeMux) {
	s.appRunning = map[string]bool{}
	s.appStreams = map[string]int{}
	s.appDone = make(chan struct{})
	s.appFetchLimit = httpx.NewBoundedRateLimiter(time.Minute, 60)
	s.appReadLimit = httpx.NewBoundedRateLimiter(time.Minute, 120)
	s.appWriteLimit = httpx.NewBoundedRateLimiter(time.Minute, 20)
	const root = "/api/v1/pages/{id}/"
	for route, fn := range map[string]appHandler{
		"GET connections": s.appConnections, "PUT connections/{name}": s.putAppConnection,
		"DELETE connections/{name}": s.deleteAppConnection, "POST connections/{name}/fetch": s.fetchAppConnection,
		"GET sync-jobs": s.appJobs, "POST sync-jobs": s.saveAppJob, "PATCH sync-jobs/{jobId}": s.saveAppJob,
		"DELETE sync-jobs/{jobId}": s.deleteAppJob, "POST sync-jobs/{jobId}/run": s.triggerAppJob,
	} {
		method, path, _ := strings.Cut(route, " ")
		handle(mux, method+" "+root+path, func(w http.ResponseWriter, r *http.Request) error {
			actor, err := s.Actor(r)
			if err != nil {
				return err
			}
			if strings.HasSuffix(path, "/fetch") || strings.HasSuffix(path, "/run") {
				if err = s.appFetchLimit.Consume(actor.User.ID+":"+httpx.ClientIPFromRequest(r, s.TrustProxy), "外部请求过于频繁，请稍后再试。"); err != nil {
					return err
				}
			}
			id := r.PathValue("id")
			scope, err := s.requireApp(s.Store.DB, actor, id, method != "GET" && !strings.HasSuffix(path, "/fetch"))
			if err != nil {
				return err
			}
			return fn(w, r, appTarget{actor, id, scope})
		})
	}
	const pub = "/api/public/{token}/apps/{appId}"
	handle(mux, "GET "+pub, s.openPublicApp)
	handle(mux, "POST "+pub+"/fetch", s.fetchPublicApp)
	handle(mux, "POST "+pub+"/data", s.publicAppData)
	handle(mux, "GET "+pub+"/events", s.publicAppEvents)
}

func (s *Service) stopApps() {
	s.appMu.Lock()
	defer s.appMu.Unlock()
	close(s.appDone)
	s.appDone = make(chan struct{})
	s.appCache = nil
	s.appCacheBytes = 0
}

type appTarget struct {
	actor     store.Actor
	id, scope string
}
type appHandler func(http.ResponseWriter, *http.Request, appTarget) error

func (s *Service) requireApp(q store.Querier, actor store.Actor, id string, write bool) (string, error) {
	p, err := s.V1.ActivePageQ(q, actor, id, write)
	if err != nil {
		return "", err
	}
	if p.Page.Kind != "app" {
		return "", httpx.Fail(400, "目标页面不是小应用。", "bad_request")
	}
	return p.Scope, nil
}

func (s *Service) appPrivateNet() bool {
	if f := s.AppConfig.IsPrivateNetAllowed; f != nil {
		return f()
	}
	env := strings.ToLower(strings.TrimSpace(os.Getenv("WEBHOOK_ALLOW_PRIVATE_NET")))
	return s.Store.GetBoolSetting("webhookAllowPrivateNet", env == "1" || env == "yes" || env == "true")
}

// Keep absent properties distinct from explicit nulls across PUT and PATCH.
func appInput(r *http.Request) (row, error) {
	obj := row{}
	if err := httpx.ReadJSONOptional(r, 4<<20, &obj); err != nil {
		return nil, err
	}
	if obj == nil {
		return nil, badInput()
	}
	return obj, nil
}
func appDecode(obj row, dst any, allowed ...string) error {
	for k, v := range obj {
		if !slices.Contains(allowed, k) || (v == nil && k != "body") {
			return badInput()
		}
	}
	b, err := json.Marshal(obj)
	if err != nil || json.Unmarshal(b, dst) != nil {
		return badInput()
	}
	return nil
}

var appConnectionName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)
var appMethods = []string{"GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"}
var appHeaderKey = regexp.MustCompile("^[a-zA-Z0-9!#$%&'*+.^_`|~-]+$")

func appValidHeaders(v any) bool {
	if v == nil {
		return true
	}
	h, ok := v.(row)
	if !ok || len(h) > 30 {
		return false
	}
	for k, v := range h {
		str, ok := v.(string)
		if !ok || len(k) > 128 || !appHeaderKey.MatchString(k) || ot.UTF16Len(str) > 8192 || strings.ContainsAny(str, "\x00\r\n") {
			return false
		}
	}
	return true
}

type appConnection struct {
	BaseURL           string            `json:"baseUrl"`
	Methods           []string          `json:"methods"`
	Headers           map[string]string `json:"headers"`
	Public            bool              `json:"allowPublic"`
	Cache             int               `json:"cacheSeconds"`
	Timeout           int               `json:"timeoutMs"`
	id, name, updated string
}

const appSelectConnection = "SELECT id,name,base_url,methods_json,headers_json,allow_public,cache_seconds,timeout_ms,updated_at FROM app_connections WHERE app_page_id=? AND scope=?"

func readAppConnection(sc interface{ Scan(...any) error }) (appConnection, error) {
	var c appConnection
	var methods, headers string
	if err := sc.Scan(&c.id, &c.name, &c.BaseURL, &methods, &headers, &c.Public, &c.Cache, &c.Timeout, &c.updated); err != nil {
		return c, err
	}
	if json.Unmarshal([]byte(methods), &c.Methods) != nil || len(c.Methods) == 0 {
		c.Methods = []string{"GET"}
	}
	if json.Unmarshal([]byte(headers), &c.Headers) != nil || c.Headers == nil {
		c.Headers = map[string]string{}
	}
	return c, nil
}

func (c appConnection) dto(public bool) row {
	out := row{"name": c.name, "methods": c.Methods, "cacheSeconds": c.Cache}
	if !public {
		out["id"], out["baseUrl"], out["allowPublic"], out["timeoutMs"], out["updatedAt"] = c.id, c.BaseURL, c.Public, c.Timeout, c.updated
		out["headerKeys"] = slices.Sorted(maps.Keys(c.Headers))
		if len(c.Headers) == 0 {
			out["headerKeys"] = []string{}
		}
	}
	return out
}

func (t appTarget) connection(q store.Querier, name string) (appConnection, error) {
	return readAppConnection(q.QueryRow(appSelectConnection+" AND name=?", t.id, t.scope, name))
}

func (t appTarget) connections(q store.Querier, public bool) ([]row, error) {
	stmt := appSelectConnection
	if public {
		stmt += " AND allow_public=1"
	}
	rs, err := q.Query(stmt+" ORDER BY name", t.id, t.scope)
	if err != nil {
		return nil, err
	}
	defer rs.Close()
	list := []row{}
	for rs.Next() {
		c, err := readAppConnection(rs)
		if err != nil {
			return nil, err
		}
		list = append(list, c.dto(public))
	}
	return list, rs.Err()
}

func (s *Service) appConnections(w http.ResponseWriter, _ *http.Request, t appTarget) error {
	list, err := t.connections(s.Store.DB, false)
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, row{"connections": list})
	return nil
}
func (s *Service) appWrite(t appTarget, fn func(*sql.Tx) error) error {
	return s.Store.Transaction(func(tx *sql.Tx) error {
		scope, err := s.requireApp(tx, t.actor, t.id, true)
		if err != nil {
			return err
		}
		if scope != t.scope {
			return httpx.Fail(409, "应用空间已变更。", "conflict")
		}
		return fn(tx)
	})
}
func appOriginPort(u *url.URL) string {
	if p := u.Port(); p != "" {
		return p
	}
	if strings.EqualFold(u.Scheme, "https") {
		return "443"
	}
	return "80"
}

func appSameOrigin(a, b *url.URL) bool {
	return strings.EqualFold(a.Scheme, b.Scheme) &&
		strings.EqualFold(a.Hostname(), b.Hostname()) &&
		appOriginPort(a) == appOriginPort(b)
}

func (s *Service) putAppConnection(w http.ResponseWriter, r *http.Request, t appTarget) error {
	name := r.PathValue("name")
	input, err := appInput(r)
	if err != nil {
		return err
	}
	base, ok := input["baseUrl"].(string)
	if !ok || !appConnectionName.MatchString(name) || !appValidHeaders(input["headers"]) {
		return badInput()
	}
	u, err := appValidateURL(base, s.appPrivateNet())
	if err != nil {
		return err
	}
	var c appConnection
	status := 200
	err = s.appWrite(t, func(tx *sql.Tx) error {
		c, err = t.connection(tx, name)
		if err == sql.ErrNoRows {
			var n int
			if err = tx.QueryRow("SELECT COUNT(*) FROM app_connections WHERE app_page_id=? AND scope=?", t.id, t.scope).Scan(&n); err != nil {
				return err
			}
			if n >= 30 {
				return httpx.Fail(400, "单个小应用最多配置 30 个外部连接。", "limit_exceeded")
			}
			c = appConnection{id: httpx.NewUUID(), name: name, Methods: []string{"GET"}, Headers: map[string]string{}, Timeout: 15000}
			status = 201
		} else if err != nil {
			return err
		}
		if _, set := input["headers"]; set {
			c.Headers = nil
		} else if len(c.Headers) != 0 {
			// A change of origin must never forward the previous host's credentials.
			old, parseErr := url.Parse(c.BaseURL)
			if parseErr != nil || !appSameOrigin(old, u) {
				return httpx.Fail(400, "连接地址已跨域，请重新提供 headers 或传入空对象清除旧凭据。", "bad_request")
			}
		}
		if err := appDecode(input, &c, "baseUrl", "methods", "headers", "allowPublic", "cacheSeconds", "timeoutMs"); err != nil {
			return err
		}
		if len(c.Methods) < 1 || len(c.Methods) > 6 || c.Cache < 0 || c.Cache > 86400 || c.Timeout < 1000 || c.Timeout > 30000 {
			return badInput()
		}
		var unique []string
		for _, m := range c.Methods {
			if !slices.Contains(appMethods, m) {
				return badInput()
			}
			if !slices.Contains(unique, m) {
				unique = append(unique, m)
			}
		}
		c.Methods = unique
		c.BaseURL = u.String()
		c.updated = httpx.FormatMillisISO(s.Now().UnixMilli())
		methods, _ := json.Marshal(c.Methods)
		headers, _ := json.Marshal(c.Headers)
		_, err := tx.Exec(`INSERT INTO app_connections(id,app_page_id,scope,name,base_url,methods_json,headers_json,allow_public,cache_seconds,timeout_ms,created_by,created_at,updated_at)
 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET base_url=excluded.base_url,methods_json=excluded.methods_json,headers_json=excluded.headers_json,allow_public=excluded.allow_public,cache_seconds=excluded.cache_seconds,timeout_ms=excluded.timeout_ms,updated_at=excluded.updated_at`, c.id, t.id, t.scope, name, c.BaseURL, string(methods), string(headers), c.Public, c.Cache, c.Timeout, t.actor.User.ID, c.updated, c.updated)
		return err
	})
	if err != nil {
		return err
	}
	s.evictAppCache(c.id)
	httpx.WriteJSON(w, status, row{"connection": c.dto(false)})
	return nil
}

func (s *Service) deleteAppConnection(w http.ResponseWriter, r *http.Request, t appTarget) error {
	name := r.PathValue("name")
	var id string
	err := s.appWrite(t, func(tx *sql.Tx) error {
		err := tx.QueryRow("DELETE FROM app_connections WHERE app_page_id=? AND scope=? AND name=? RETURNING id", t.id, t.scope, name).Scan(&id)
		if err == sql.ErrNoRows {
			return appNoConnection(name)
		}
		return err
	})
	if err != nil {
		return err
	}
	s.evictAppCache(id)
	httpx.WriteJSON(w, 200, row{"ok": true, "deleted": name})
	return nil
}

func appNoConnection(name string) error {
	return httpx.Fail(404, fmt.Sprintf("连接「%s」不存在。", name), "not_found")
}
func (s *Service) fetchAppConnection(w http.ResponseWriter, r *http.Request, t appTarget) error {
	input, err := parseAppFetch(r, false)
	if err != nil {
		return err
	}
	return s.fetchByName(w, r, t, r.PathValue("name"), input, false)
}
func (s *Service) fetchByName(w http.ResponseWriter, r *http.Request, t appTarget, name string, input appFetchInput, public bool) error {
	c, err := t.connection(s.Store.DB, name)
	if err == sql.ErrNoRows {
		return appNoConnection(name)
	}
	if err != nil {
		return err
	}
	out, err := s.appFetch(r.Context(), c, input, public, false, t.actor.User.ID)
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, out)
	return nil
}
