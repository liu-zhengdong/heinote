package federation

import (
	"database/sql"
	"encoding/json"
	"net/http"
	"slices"

	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/ot"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
	"github.com/liu-zhengdong/heinote/backend/internal/v1"
)

type publicApp struct {
	appTarget
	bindings []core.AppDatabaseAccess
}

func (s *Service) appRate(r *http.Request, write bool) error {
	ip := httpx.ClientIPFromRequest(r, s.TrustProxy)
	if write {
		return s.appWriteLimit.Consume(ip, "写入请求过于频繁，请稍后再试。")
	}
	return s.appReadLimit.Consume(ip, "")
}

// Publication decides which apps are visible. Load only the chosen app's
// current bindings from private storage, never from the sanitized public DTO.
func (s *Service) sharedApp(r *http.Request) (*publicApp, error) {
	doc, err := s.Workspace.PublicDocument(r.Context(), r.PathValue("token"), nil)
	if err != nil {
		return nil, err
	}
	share, _ := doc["share"].(row)
	raw, _ := doc["pages"].(json.RawMessage)
	var pages []struct{ ID, Kind string }
	if err = json.Unmarshal(raw, &pages); err != nil {
		return nil, err
	}
	id := r.PathValue("appId")
	missing := httpx.Fail(404, "小应用不在此分享中。", "not_found")
	if !slices.ContainsFunc(pages, func(page struct{ ID, Kind string }) bool { return page.ID == id && page.Kind == "app" }) {
		return nil, missing
	}
	var ownerID, scope string
	var config []byte
	err = s.Store.DB.QueryRowContext(r.Context(), `SELECT s.user_id,s.scope,json_extract(p.value,'$.app')
 FROM shares s JOIN records p ON p.scope=s.scope AND p.collection='pages' AND p.id=?
 JOIN users u ON u.id=s.user_id AND u.disabled=0
 WHERE s.token=? AND s.page_id=? AND json_extract(p.value,'$.kind')='app'`, id, share["token"], share["pageId"]).Scan(&ownerID, &scope, &config)
	if err == sql.ErrNoRows {
		return nil, missing
	}
	if err != nil {
		return nil, err
	}
	var app core.AppConfig
	if json.Unmarshal(config, &app) != nil || app.Enabled == nil || *app.Enabled == "" {
		return nil, httpx.Fail(404, "小应用尚未启用。", "not_found")
	}
	owner, err := s.Store.UserByID(ownerID)
	if err != nil {
		return nil, err
	}
	if owner == nil {
		return nil, missing
	}
	t := appTarget{store.Actor{User: *owner, DisplayName: "公开分享"}, id, scope}
	p := &publicApp{appTarget: t}
	seen := map[string]int{}
	for _, b := range app.Databases {
		if b.ID == "" || !b.Read && !b.Write {
			continue
		}
		if i, ok := seen[b.ID]; ok {
			p.bindings[i].Write = p.bindings[i].Write || b.Write
			continue
		}
		seen[b.ID] = len(p.bindings)
		b.Read = true
		p.bindings = append(p.bindings, b)
	}
	return p, nil
}

func (s *Service) openPublicApp(w http.ResponseWriter, r *http.Request) error {
	if err := s.appRate(r, false); err != nil {
		return err
	}
	p, err := s.sharedApp(r)
	if err != nil {
		return err
	}
	list, err := p.connections(s.Store.DB, true)
	if err != nil {
		return err
	}
	dbs := []row{}
	for _, b := range p.bindings {
		title := b.ID
		db, err := s.V1.ActivePageQ(s.Store.DB, p.actor, b.ID, false)
		if err == nil && db.Page.Kind == "database" {
			title = db.Page.Title
		}
		dbs = append(dbs, row{"id": b.ID, "read": b.Read, "write": b.Write, "title": title})
	}
	httpx.WriteJSON(w, 200, row{"databases": dbs, "connections": list})
	return nil
}

func (s *Service) fetchPublicApp(w http.ResponseWriter, r *http.Request) error {
	input, err := parseAppFetch(r, true)
	if err != nil {
		return err
	}
	if err = s.appRate(r, input.Method != "GET" && input.Method != "HEAD"); err != nil {
		return err
	}
	p, err := s.sharedApp(r)
	if err != nil {
		return err
	}
	return s.fetchByName(w, r, p.appTarget, input.Connection, input, true)
}

func (p *publicApp) boundDB(args row, write bool) (string, error) {
	id, _ := args["db"].(string)
	if id == "" && len(p.bindings) == 1 {
		id = p.bindings[0].ID
	}
	if id == "" {
		return "", httpx.Fail(400, "调用未指明数据源。", "bad_request")
	}
	for _, b := range p.bindings {
		if b.ID == id {
			if write && !b.Write {
				return "", httpx.Fail(403, "该数据源未授予写入权限。", "forbidden")
			}
			return id, nil
		}
	}
	return "", httpx.Fail(403, "数据源未绑定到该应用。", "forbidden")
}

func (s *Service) publicAppData(w http.ResponseWriter, r *http.Request) error {
	var call struct {
		Op        string  `json:"op"`
		Args      row     `json:"args"`
		RequestID *string `json:"requestId"`
	}
	input, err := appInput(r)
	if err != nil {
		return err
	}
	if err = appDecode(input, &call, "op", "args", "requestId"); err != nil {
		return err
	}
	if !slices.Contains([]string{"schema", "rows.list", "rows.query", "rows.create", "rows.update"}, call.Op) {
		return badInput()
	}
	if call.RequestID != nil && (*call.RequestID == "" || ot.UTF16Len(*call.RequestID) > 256) {
		return badInput()
	}
	write := call.Op == "rows.create" || call.Op == "rows.update"
	if err = s.appRate(r, write); err != nil {
		return err
	}
	p, err := s.sharedApp(r)
	if err != nil {
		return err
	}
	args := call.Args
	if args == nil {
		args = row{}
	}
	id, err := p.boundDB(args, write)
	if err != nil {
		return err
	}
	delete(args, "db")
	switch call.Op {
	case "schema":
		data, err := s.V1.GetDatabaseSummary(p.actor, id)
		if err != nil {
			return err
		}
		cfg := data["database"].(core.DatabaseConfig)
		httpx.WriteJSON(w, 200, row{"id": id, "title": data["title"], "revision": data["revision"], "properties": cfg.Properties, "views": cfg.Views})
	case "rows.list", "rows.query":
		delete(args, "requestId")
		out, err := s.appQueryRows(p.actor, id, args)
		if err != nil {
			v1.WriteError(w, err)
			return nil
		}
		httpx.WriteJSON(w, 200, out)
	default:
		if call.RequestID != nil {
			args["requestId"] = *call.RequestID
		}
		reqID, _ := args["requestId"].(string)
		if reqID == "" || ot.UTF16Len(reqID) > 256 {
			return badInput()
		}
		method, rowID := "POST", ""
		if call.Op == "rows.update" {
			method = "PATCH"
			rowID, _ = args["rowId"].(string)
			if rowID == "" || ot.UTF16Len(rowID) > 256 {
				return badInput()
			}
			delete(args, "rowId")
		}
		if err = s.appWriteRow(r.Context(), w, p.actor, method, r.URL.Path, id, rowID, args); err != nil {
			v1.WriteError(w, err)
		}
	}
	return nil
}

// Public callers have a 1000-row window, the underlying v1 read is capped
// at 100. Preserve the nextOffset and schema revision from v1.
func (s *Service) appQueryRows(who store.Actor, dbID string, args row) (row, error) {
	if v, ok := args["query"]; ok {
		if q, ok := v.(string); !ok || ot.UTF16Len(q) > 10000 {
			return nil, badInput()
		}
	}
	if v, ok := args["viewId"]; ok {
		if id, ok := v.(string); !ok || id == "" || ot.UTF16Len(id) > 256 {
			return nil, badInput()
		}
	}
	limit := 100
	if raw, ok := args["limit"]; ok {
		n, ok := raw.(float64)
		if !ok || n < 1 || n > 1000 || n != float64(int(n)) {
			return nil, badInput()
		}
		limit = int(n)
	}
	if v, ok := args["offset"]; ok {
		if n, ok := v.(float64); !ok || n < 0 || n > 9007199254740991 || n != float64(int(n)) {
			return nil, badInput()
		}
	}
	var all []row
	for {
		args["limit"] = float64(min(limit-len(all), 100))
		out, err := s.V1.QueryDatabaseRows(who, dbID, args)
		if err != nil {
			return nil, err
		}
		current := out["rows"].([]row)
		all = append(all, current...)
		if len(current) == 0 || out["hasMore"] != true || len(all) >= limit {
			if len(all) > 0 {
				out["rows"] = all
			}
			return out, nil
		}
		args["offset"] = float64(out["nextOffset"].(int))
	}
}
