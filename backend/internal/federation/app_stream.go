package federation

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"sync"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/db"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
)

// The commit callback only retains page identities until the next flush.
// Never block a writer on a client's network, or buffer document payloads.
type appChanges struct {
	mu     sync.Mutex
	wake   chan struct{}
	pages  map[string]bool
	scopes map[string]bool
}

func (ch *appChanges) add(n collab.CommitNotification) {
	ch.mu.Lock()
	defer ch.mu.Unlock()
	if len(n.Events) == 0 {
		for _, scope := range n.Scopes {
			ch.scopes[scope] = true
		}
	}
	for _, event := range n.Events {
		ch.pages[event.PageID] = true
	}
	select {
	case ch.wake <- struct{}{}:
	default:
	}
}

func (ch *appChanges) take() (map[string]bool, map[string]bool) {
	ch.mu.Lock()
	defer ch.mu.Unlock()
	pages, scopes := ch.pages, ch.scopes
	ch.pages, ch.scopes = map[string]bool{}, map[string]bool{}
	return pages, scopes
}

func (s *Service) appStreamTargets(p *publicApp) map[string]string {
	bound := map[string]string{}
	for _, b := range p.bindings {
		page, err := s.V1.ActivePageQ(s.Store.DB, p.actor, b.ID, false)
		if err == nil && page.Page.Kind == "database" {
			bound[b.ID] = page.Scope
		}
	}
	return bound
}

func (s *Service) appStreamRows(bound map[string]string) (map[string]string, error) {
	known := map[string]string{}
	if len(bound) == 0 {
		return known, nil
	}
	scopeSet := make(map[string]bool, len(bound))
	scopes := make([]string, 0, len(bound))
	dbIDs := make([]string, 0, len(bound))
	for id, scope := range bound {
		dbIDs = append(dbIDs, id)
		if !scopeSet[scope] {
			scopeSet[scope] = true
			scopes = append(scopes, scope)
		}
	}
	scopeMarks, scopeArgs := db.InPlaceholders(scopes)
	err := db.QueryInChunks(
		s.Store.DB,
		"SELECT scope, id, json_extract(value,'$.parent_id') FROM records WHERE scope IN ("+scopeMarks+") AND collection='pages' AND json_extract(value,'$.parent_id') IN (",
		")",
		scopeArgs,
		dbIDs,
		nil,
		func(rs *sql.Rows) error {
			var scope, rowID, parentID string
			if err := rs.Scan(&scope, &rowID, &parentID); err != nil {
				return err
			}
			if bound[parentID] == scope {
				known[rowID] = parentID
			}
			return nil
		},
	)
	if err != nil {
		return nil, err
	}
	return known, nil
}

func (s *Service) writeAppChanges(w http.ResponseWriter, r *http.Request, ch *appChanges, known map[string]string) error {
	pages, scopes := ch.take()
	p, err := s.sharedApp(r)
	if err != nil {
		return err
	}
	bound := s.appStreamTargets(p)
	dirty := map[string]bool{}
	for db, scope := range bound {
		if scopes[scope] || pages[db] {
			dirty[db] = true
		}
	}
	for id := range pages {
		if prev := known[id]; bound[prev] != "" {
			dirty[prev] = true
		}
		delete(known, id)
		if bound[id] != "" {
			continue
		}
		rec, scope := s.V1.PageRecordQ(s.Store.DB, p.actor, id)
		if parent, ok := rec["parent_id"].(string); ok && scope != "" && bound[parent] == scope {
			dirty[parent] = true
			known[id] = parent
		}
	}
	now := s.Now().UnixMilli()
	for db := range dirty {
		b, _ := json.Marshal(row{"databaseId": db, "at": now})
		if _, err := fmt.Fprintf(w, "event: change\ndata: %s\n\n", b); err != nil {
			return err
		}
	}
	return nil
}

func (s *Service) publicAppEvents(w http.ResponseWriter, r *http.Request) error {
	if err := s.appRate(r, false); err != nil {
		return err
	}
	p, err := s.sharedApp(r)
	if err != nil {
		return err
	}
	ip := httpx.ClientIPFromRequest(r, s.TrustProxy)
	s.appMu.Lock()
	done := s.appDone
	if s.appStreams[ip] >= 10 || s.appStreamCount >= 200 {
		s.appMu.Unlock()
		return httpx.Fail(429, "实时连接数已达上限，请稍后再试。", "too_many_streams")
	}
	s.appStreams[ip]++
	s.appStreamCount++
	s.appMu.Unlock()
	defer func() {
		s.appMu.Lock()
		defer s.appMu.Unlock()
		s.appStreamCount--
		s.appStreams[ip]--
		if s.appStreams[ip] == 0 {
			delete(s.appStreams, ip)
		}
	}()
	changes := &appChanges{wake: make(chan struct{}, 1), pages: map[string]bool{}, scopes: map[string]bool{}}
	unsubscribe := s.Store.Collab.OnCommit(changes.add)
	defer unsubscribe()
	known, err := s.appStreamRows(s.appStreamTargets(p))
	if err != nil {
		return err
	}
	h := w.Header()
	h.Set("Content-Type", "text/event-stream; charset=utf-8")
	h.Set("Cache-Control", "no-cache, no-transform")
	h.Set("Connection", "keep-alive")
	h.Set("X-Accel-Buffering", "no")
	ctrl := http.NewResponseController(w)
	if _, err = io.WriteString(w, "event: ready\ndata: {\"ok\":true}\n\n"); err != nil || ctrl.Flush() != nil {
		return nil
	}
	heartbeat := time.NewTicker(25 * time.Second)
	defer heartbeat.Stop()
	var flush <-chan time.Time
	for {
		select {
		case <-done:
			return nil
		case <-r.Context().Done():
			return nil
		case <-changes.wake:
			if flush == nil {
				flush = time.After(120 * time.Millisecond)
			}
		case <-flush:
			flush = nil
			if s.writeAppChanges(w, r, changes, known) != nil || ctrl.Flush() != nil {
				return nil
			}
		case <-heartbeat.C:
			if _, err = io.WriteString(w, ": ping\n\n"); err != nil || ctrl.Flush() != nil {
				return nil
			}
		}
	}
}
