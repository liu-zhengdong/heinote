package federation

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
	"github.com/liu-zhengdong/heinote/backend/internal/v1"
)

// Use the v1 mutation path for revision checks, idempotency, relation mirrors,
// audit and room notifications. Only the actor and validated input cross over.
func (s *Service) appWriteRow(ctx context.Context, w http.ResponseWriter, actor store.Actor, method, source, dbID, rowID string, input row) error {
	svc := v1.NewService(v1.Deps{Store: s.Store, Hub: s.Hub, Actor: func(*http.Request) (store.Actor, error) { return actor, nil }})
	var apply func(http.ResponseWriter, *http.Request) error
	switch method {
	case "POST":
		apply = svc.HandleCreateDatabaseRow
	case "PATCH":
		apply = svc.HandleUpdateDatabaseRow
	case "DELETE":
		apply = svc.HandleDeleteDatabaseRow
	default:
		return badInput()
	}
	body, err := core.MarshalJSONNoEscape(input)
	if err != nil {
		return err
	}
	r, err := http.NewRequestWithContext(ctx, method, "/app-mutations/", bytes.NewReader(body))
	if err != nil {
		return err
	}
	r.URL.Path += url.PathEscape(source) + "/" + url.PathEscape(dbID) + "/" + url.PathEscape(rowID)
	r.SetPathValue("id", dbID)
	r.SetPathValue("rowId", rowID)
	return apply(w, r)
}

type appSilentReply struct{ io.Writer }

func (appSilentReply) Header() http.Header { return http.Header{} }
func (appSilentReply) WriteHeader(int)     {}

func (s *Service) appJobDB(q store.Querier, who store.Actor, j appJob) (*core.NotePage, error) {
	db, err := s.V1.ActivePageQ(q, who, j.DB, true)
	if err != nil {
		return nil, err
	}
	if db.Page.Kind != "database" || db.Scope != j.scope {
		return nil, httpx.Fail(400, "目标数据库必须与应用在同一权限范围。", "bad_request")
	}
	return db.Page, nil
}

func appDot(v any, path string) any {
	for _, part := range strings.Split(strings.TrimSpace(path), ".") {
		switch part {
		case "":
			continue
		case "__proto__", "prototype", "constructor":
			return nil
		}
		switch item := v.(type) {
		case row:
			v = item[part]
		case []any:
			i, err := strconv.Atoi(part)
			if err != nil || i < 0 || i >= len(item) {
				return nil
			}
			v = item[i]
		default:
			return nil
		}
	}
	return v
}
func appScalar(v any, kind string) string {
	if v == nil {
		return ""
	}
	if kind == "checkbox" {
		if v == true || v == "true" || v == float64(1) {
			return "true"
		}
		return ""
	}
	switch val := v.(type) {
	case string:
		return val
	case []any:
		strs := make([]string, 0, len(val))
		for _, x := range val {
			switch x.(type) {
			case string, float64:
				strs = append(strs, appScalar(x, ""))
			default:
				strs = nil
			}
			if strs == nil {
				break
			}
		}
		if strs != nil {
			v = strs
		}
	}
	data, _ := core.MarshalJSONNoEscape(v)
	return string(data)
}

func (m appMapping) mapItem(item any, props map[string]core.DatabaseProperty, fallback string) (key, title string, fields row) {
	fields = row{}
	for id, p := range m.Fields {
		def, ok := props[id]
		if !ok {
			continue
		}
		v := appScalar(appDot(item, p), def.Type)
		if (def.Type == "select" || def.Type == "status") && len(def.Options) > 0 && v != "" && !slices.Contains(def.Options, v) {
			continue
		}
		fields[id] = v
	}
	if m.KeyPath != "" {
		key = appScalar(appDot(item, m.KeyPath), "")
		if _, ok := props[m.KeyProp]; ok && key != "" && fields[m.KeyProp] == nil {
			fields[m.KeyProp] = key
		}
	}
	if m.TitlePath != "" {
		title = strings.TrimSpace(appScalar(appDot(item, m.TitlePath), ""))
	}
	if title == "" {
		title = key
	}
	if title == "" {
		title = fallback
	}
	return
}

func (s *Service) syncAppJob(ctx context.Context, j appJob, trigger *store.Actor) (string, error) {
	started := s.Now()
	var actor store.Actor
	if trigger != nil {
		actor = *trigger
	} else {
		u, err := s.Store.UserByID(j.owner)
		if err != nil {
			return "", err
		}
		if u == nil || s.Store.IsUserDisabled(j.owner) {
			return "", httpx.Fail(403, "定时任务所属账号不可用。")
		}
		actor = store.Actor{User: *u, DisplayName: "定时同步 · " + j.Name}
	}
	scope, err := s.requireApp(s.Store.DB, actor, j.appID, true)
	if err != nil {
		return "", err
	}
	if scope != j.scope {
		return "", httpx.Fail(409, "应用空间已变更，请重新配置定时任务。")
	}
	t := appTarget{actor, j.appID, scope}
	conn, err := t.connection(s.Store.DB, j.Connection)
	if err == sql.ErrNoRows {
		return "", appNoConnection(j.Connection)
	}
	if err != nil {
		return "", err
	}
	if _, err = s.appJobDB(s.Store.DB, actor, j); err != nil {
		return "", err
	}
	data, err := s.appFetch(ctx, conn, appFetchInput{Path: j.Path, Method: j.Method, Body: j.Body}, false, true, actor.User.ID)
	if err != nil {
		return "", err
	}
	if data["ok"] != true {
		return "", httpx.Fail(502, fmt.Sprintf("上游返回 HTTP %d", data["status"]))
	}
	var parsed any
	raw, ok := data["json"].(json.RawMessage)
	if !ok || json.Unmarshal(raw, &parsed) != nil || parsed == nil {
		return "", httpx.Fail(502, "上游响应不是有效的 JSON，无法映射到数据库。")
	}
	var items []any
	switch v := appDot(parsed, j.Mapping.ItemsPath).(type) {
	case []any:
		items = v
	case row:
		items = []any{v}
	default:
		return "", httpx.Fail(502, "上游数据路径未返回列表或对象，已跳过同步。")
	}
	if len(items) > 500 {
		if j.Mapping.Prune {
			return "", httpx.Fail(502, "数据超出同步上限，已停止清理以免误删。")
		}
		items = items[:500]
	}
	// A remote response may arrive after an editor disabled, changed or
	// deleted the job. Never apply it using a stale mapping or owner.
	current, err := t.job(s.Store.DB, j.ID)
	if err != nil {
		return "", err
	}
	if current.Updated != j.Updated || trigger == nil && !current.Enabled {
		return "", httpx.Fail(409, "定时任务已变更。")
	}
	if s.Store.IsUserDisabled(j.owner) && trigger == nil {
		return "", httpx.Fail(403, "定时任务所属账号不可用。")
	}
	if scope, err := s.requireApp(s.Store.DB, actor, j.appID, true); err != nil || scope != j.scope {
		return "", httpx.Fail(409, "应用空间或权限已变更。")
	}
	return s.applyAppItems(ctx, actor, j, items, started)
}

func (s *Service) applyAppItems(ctx context.Context, actor store.Actor, j appJob, items []any, started time.Time) (string, error) {
	db, err := s.appJobDB(s.Store.DB, actor, j)
	if err != nil {
		return "", err
	}
	rev, err := s.V1.PageRevisionQ(s.Store.DB, j.scope, j.DB)
	if err != nil {
		return "", err
	}
	pages, err := s.V1.ProjectPagesQ(s.Store.DB, actor, "")
	if err != nil {
		return "", err
	}
	rows := core.DatabaseRows(pages, j.DB)
	props := map[string]core.DatabaseProperty{}
	if db.Database != nil {
		for _, prop := range db.Database.Properties {
			props[prop.ID] = prop
		}
	}
	keyed := j.Mapping.KeyPath != "" && j.Mapping.KeyProp != ""
	keyedRows := map[string]*core.NotePage{}
	if keyed {
		for _, r := range rows {
			if k := r.Properties[j.Mapping.KeyProp]; k != "" && keyedRows[k] == nil {
				keyedRows[k] = r
			}
		}
	}
	run := func(r *core.NotePage, method string, body row) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		id := ""
		body["requestId"] = httpx.NewUUID()
		body["baseRevision"] = rev
		if r != nil {
			id = r.ID
			current, err := s.V1.PageRevisionQ(s.Store.DB, j.scope, id)
			if err != nil {
				return err
			}
			body["databaseRevision"] = rev
			body["baseRevision"] = current
		}
		return s.appWriteRow(ctx, appSilentReply{io.Discard}, actor, method, j.ID, j.DB, id, body)
	}
	created, updated, pruned := 0, 0, 0
	seen := map[string]bool{}
	for _, item := range items {
		k, title, fields := j.Mapping.mapItem(item, props, j.Name)
		if keyed && j.Mapping.Prune && k == "" {
			return "", httpx.Fail(502, "同步数据缺少主键，已停止清理。")
		}
		if keyed && k != "" && seen[k] {
			continue
		}
		seen[k] = true
		r := keyedRows[k]
		body := row{"title": title, "properties": fields}
		if r == nil {
			if err := run(nil, "POST", body); err != nil {
				return "", err
			}
			created++
		} else {
			changed := r.Title != title
			for id, val := range fields {
				if r.Properties[id] != val {
					changed = true
					break
				}
			}
			if changed {
				if err := run(r, "PATCH", body); err != nil {
					return "", err
				}
				updated++
			}
		}
	}
	if keyed && j.Mapping.Prune {
		for _, r := range rows {
			if key := r.Properties[j.Mapping.KeyProp]; key != "" && !seen[key] {
				if err := run(r, "DELETE", row{}); err != nil {
					return "", err
				}
				pruned++
			}
		}
	}
	elapsed := s.Now().Sub(started).Seconds()
	if created+updated+pruned == 0 {
		return fmt.Sprintf("无变更 · 共 %d 条 (%.1fs)", len(items), elapsed), nil
	}
	return fmt.Sprintf("新增 %d · 更新 %d · 关闭 %d (%.1fs)", created, updated, pruned, elapsed), nil
}
