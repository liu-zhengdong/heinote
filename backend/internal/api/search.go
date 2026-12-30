package api

import (
	"net/http"
	"strconv"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/search"
)

func (rt *Router) registerSearchRoutes() {
	rt.handle("GET /api/v1/search", func(w http.ResponseWriter, r *http.Request) error {
		who, err := rt.actor(r)
		if err != nil {
			return err
		}
		if err := rt.searchLimiter.Consume(who.User.ID, "搜索请求过于频繁，请稍后再试。"); err != nil {
			return err
		}
		q := r.URL.Query().Get("q")
		if runes := []rune(q); len(runes) > 500 {
			q = string(runes[:500])
		}
		wantedSpace := r.URL.Query().Get("space")
		includeArchived := r.URL.Query().Get("include_archived")
		limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
		offset, _ := strconv.Atoi(r.URL.Query().Get("offset"))

		var res search.SearchResult
		err = rt.cfg.Store.WithLock(func() error {
			if wantedSpace != "" {
				if _, err := rt.cfg.Store.ScopeQ(rt.cfg.Store.DB, who, wantedSpace, false); err != nil {
					return err
				}
			}
			scopeCtx, err := search.LoadScopeContext(rt.cfg.Store.DB, who.User.ID, func(sc string) bool {
				return rt.cfg.Store.ScopeAllowed(who, sc)
			}, wantedSpace)
			if err != nil {
				return err
			}
			res, err = search.SearchPages(rt.cfg.Store.DB, rt.cfg.Store.Search, scopeCtx, search.Options{
				Query:           q,
				IncludeArchived: includeArchived,
				Limit:           limit,
				Offset:          offset,
			})
			return err
		})
		if err != nil {
			return err
		}
		httpx.WriteJSON(w, 200, res)
		return nil
	})
}
