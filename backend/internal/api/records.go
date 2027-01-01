package api

import (
	"net/http"
	"strconv"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

func isValidCollection(c string) bool {
	switch c {
	case "pages", "blocks", "versions", "page_events", "workspace_settings":
		return true
	}
	return false
}

func (rt *Router) registerRecordRoutes() {
	rt.handle("GET /api/records/locate", rt.handleLocateRecord)
	rt.handle("GET /api/records/{scope}/{collection}", rt.handleGetRecords)
	rt.mux.Handle("GET /api/collaboration", rt.Hub)
	rt.handle("GET /api/collaboration/{scope}/{pageId}/ops", rt.handleCollabOps)
	rt.handle("GET /api/collaboration/{scope}/{pageId}", rt.handleCollabSnapshot)
	rt.handle("POST /api/records/batch", rt.handleBatchRecords)
	rt.handle("POST /api/records/{scope}/{collection}/{id}", rt.handleSingleRecord)
}

func (rt *Router) handleLocateRecord(w http.ResponseWriter, r *http.Request) error {
	who, err := rt.actor(r)
	if err != nil {
		return err
	}
	pageID := r.URL.Query().Get("page")
	if len(pageID) < 1 || len(pageID) > 256 {
		return httpx.Fail(400, "输入格式无效。", "bad_request")
	}
	resolvedID, scope, spaceID, err := rt.cfg.Store.ResolvePageID(who, pageID)
	if err != nil {
		return err
	}
	if resolvedID == "" {
		return httpx.Fail(404, "页面不存在。", "not_found")
	}
	httpx.WriteJSON(w, 200, map[string]any{"scope": scope, "spaceId": spaceID, "pageId": resolvedID})
	return nil
}

func (rt *Router) handleGetRecords(w http.ResponseWriter, r *http.Request) error {
	who, err := rt.actor(r)
	if err != nil {
		return err
	}
	requestedScope := r.PathValue("scope")
	collection := r.PathValue("collection")
	var scope string
	err = rt.cfg.Store.WithLock(func() error {
		var e error
		scope, e = rt.cfg.Store.ScopeQ(rt.cfg.Store.DB, who, requestedScope, false)
		return e
	})
	if err != nil {
		return err
	}
	if !isValidCollection(collection) {
		return httpx.Fail(404, "记录集合不存在。")
	}
	if collection == "workspace_settings" && !strings.HasPrefix(scope, "user:") {
		return httpx.Fail(403, "设置仅属于个人。")
	}

	q := r.URL.Query()
	var excludeKinds []string
	if collection == "pages" {
		excludeKinds = []string{"memo", "todo"}
	}

	if anc := q.Get("ancestors"); anc != "" {
		if collection != "pages" {
			return httpx.Fail(400, "只有页面支持祖先路径查询。")
		}
		delta, err := rt.cfg.Store.PageAncestors(scope, anc)
		if err != nil {
			return err
		}
		httpx.WriteJSON(w, 200, delta)
		return nil
	}
	if idsParam := q.Get("ids"); idsParam != "" {
		rows, err := rt.cfg.Store.RecordsByIDs(scope, collection, strings.Split(idsParam, ","))
		if err != nil {
			return err
		}
		httpx.WriteJSON(w, 200, rows)
		return nil
	}

	hasAfter := q.Has("after")
	var after int64
	if hasAfter {
		parsed, err := strconv.ParseInt(q.Get("after"), 10, 64)
		if err != nil || parsed < 0 {
			return httpx.Fail(400, "输入格式无效。", "bad_request")
		}
		after = parsed
	}

	if pageSpecs := q.Get("pages"); pageSpecs != "" && hasAfter {
		return rt.handleGetRecordsByPages(w, scope, collection, pageSpecs)
	}
	if !hasAfter {
		raw, err := rt.cfg.Store.RecordsRawJSON(scope, collection, excludeKinds...)
		if err != nil {
			return err
		}
		httpx.WriteRawJSON(w, 200, raw)
		return nil
	}
	if after <= 0 {
		raw, err := rt.cfg.Store.RecordsColdDeltaRawJSON(scope, collection, excludeKinds...)
		if err != nil {
			return err
		}
		httpx.WriteRawJSON(w, 200, raw)
		return nil
	}
	delta, err := rt.cfg.Store.RecordsSince(scope, collection, after, excludeKinds...)
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, delta)
	return nil
}

func (rt *Router) handleGetRecordsByPages(w http.ResponseWriter, scope, collection, pageSpecs string) error {
	rowMap := make(map[string]store.Row)
	delSet := make(map[string]bool)
	var latest int64
	reset := false
	merge := func(d store.RecordsDelta) {
		if d.Latest > latest {
			latest = d.Latest
		}
		if d.Reset {
			reset = true
		}
		for _, row := range d.Rows {
			rowMap[row.ID] = row.Value
		}
		for _, did := range d.Deleted {
			delSet[did] = true
		}
	}
	var cold []string
	type warmSpec struct {
		pageID string
		since  int64
	}
	var warm []warmSpec
	for _, spec := range strings.Split(pageSpecs, ",") {
		pid, sinceStr, _ := strings.Cut(spec, ":")
		var since int64
		if sinceStr != "" {
			p, err := strconv.ParseInt(sinceStr, 10, 64)
			if err != nil || p < 0 {
				return httpx.Fail(400, "输入格式无效。", "bad_request")
			}
			since = p
		}
		if since <= 0 {
			cold = append(cold, pid)
		} else {
			warm = append(warm, warmSpec{pageID: pid, since: since})
		}
	}
	if len(warm) == 0 && len(cold) > 0 && len(cold) <= 200 {
		raw, err := rt.cfg.Store.RecordsColdPagesRawJSON(scope, collection, cold)
		if err != nil {
			return err
		}
		httpx.WriteRawJSON(w, 200, raw)
		return nil
	}
	if len(cold) > 0 {
		d, err := rt.cfg.Store.RecordsSincePages(scope, collection, cold, 0)
		if err != nil {
			return err
		}
		merge(d)
	}
	for _, ws := range warm {
		d, err := rt.cfg.Store.RecordsSincePages(scope, collection, []string{ws.pageID}, ws.since)
		if err != nil {
			return err
		}
		merge(d)
	}
	rows := make([]store.RecordRow, 0, len(rowMap))
	for id, val := range rowMap {
		rows = append(rows, store.RecordRow{ID: id, Value: val})
	}
	deleted := make([]string, 0, len(delSet))
	for id := range delSet {
		deleted = append(deleted, id)
	}
	httpx.WriteJSON(w, 200, store.RecordsDelta{
		Latest:  latest,
		Epoch:   rt.cfg.Store.DBEpoch,
		Reset:   reset,
		Rows:    rows,
		Deleted: deleted,
	})
	return nil
}

func (rt *Router) handleCollabOps(w http.ResponseWriter, r *http.Request) error {
	who, err := rt.actor(r)
	if err != nil {
		return err
	}
	var after int64
	if rawAfter := r.URL.Query().Get("after"); rawAfter != "" {
		parsed, err := strconv.ParseInt(rawAfter, 10, 64)
		if err != nil || parsed < 0 {
			return httpx.Fail(400, "输入格式无效。", "bad_request")
		}
		after = parsed
	}
	epoch := r.URL.Query().Get("epoch")
	res, err := rt.cfg.Store.Collab.OpsSince(who.ToCollab(), r.PathValue("scope"), r.PathValue("pageId"), after, epoch)
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, res)
	return nil
}

func (rt *Router) handleCollabSnapshot(w http.ResponseWriter, r *http.Request) error {
	who, err := rt.actor(r)
	if err != nil {
		return err
	}
	snap, err := rt.cfg.Store.Collab.Snapshot(who.ToCollab(), r.PathValue("scope"), r.PathValue("pageId"))
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, snap)
	return nil
}

func (rt *Router) handleBatchRecords(w http.ResponseWriter, r *http.Request) error {
	who, err := rt.actor(r)
	if err != nil {
		return err
	}
	var body struct {
		Writes    []store.Write             `json:"writes"`
		RequestID string                    `json:"requestId"`
		PageOps   []collab.PageOpSubmission `json:"pageOps"`
		Protocol  int                       `json:"protocol"`
	}
	if err := httpx.ReadJSON(r, 16<<20, &body); err != nil {
		return err
	}
	if len(body.RequestID) > 100 {
		return httpx.Fail(400, "输入格式无效。", "bad_request")
	}
	res, err := rt.cfg.Store.ApplyBatch(who, body.Writes, body.RequestID, body.PageOps...)
	if err != nil {
		return err
	}
	if len(body.PageOps) > 0 || body.Protocol == 2 {
		httpx.WriteJSON(w, 200, res)
	} else {
		httpx.WriteJSON(w, 200, res.Writes)
	}
	return nil
}

func (rt *Router) handleSingleRecord(w http.ResponseWriter, r *http.Request) error {
	who, err := rt.actor(r)
	if err != nil {
		return err
	}
	var wr store.Write
	if err := httpx.ReadJSON(r, 16<<20, &wr); err != nil {
		return err
	}
	wr.Scope = r.PathValue("scope")
	wr.Collection = r.PathValue("collection")
	wr.ID = r.PathValue("id")
	res, err := rt.cfg.Store.ApplyBatch(who, []store.Write{wr}, "")
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, res.Writes[0])
	return nil
}
