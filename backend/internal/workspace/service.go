// Package workspace provides workspace routes and the background purge and
// maintenance worker. Stop the service before closing its Store.
package workspace

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"log"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

type row = map[string]any

type Deps struct {
	AdminDeps
	Store       *store.Store
	Actor       func(*http.Request) (store.Actor, error)
	SessionUser func(*http.Request) *store.User
	Hub         *collab.CollabHub
	ServeFile   func(http.ResponseWriter, *http.Request, string, string) error
	ShareOrigin func(*http.Request) httpx.ShareOriginResolution
	TrustProxy  bool
	// Pause expensive cleanup during an active import.
	ImportActive        func() bool
	PurgeChunkSize      int
	PurgeDelay          time.Duration
	MaintenanceInterval time.Duration
}

type Service struct {
	Deps
	fileState
	shareState
	lifecycle sync.Mutex
	cancel    context.CancelFunc
	done      chan struct{}
	wake      chan struct{}
	purgeMu   sync.Mutex
	plan      purgePlan
}

func handle(mux *http.ServeMux, pattern string, fn func(http.ResponseWriter, *http.Request) error) {
	mux.HandleFunc(pattern, func(w http.ResponseWriter, r *http.Request) {
		if err := fn(w, r); err != nil {
			httpx.WriteError(w, err)
		}
	})
}

// Register installs both browser and Agent file routes on the same mux. The
// caller retains ownership of the HTTP listener, SQLite database and hub.
func Register(mux *http.ServeMux, d Deps) *Service {
	if d.PurgeChunkSize <= 0 {
		d.PurgeChunkSize = 100
	}
	if d.PurgeDelay <= 0 {
		d.PurgeDelay = 20 * time.Millisecond
	}
	if d.MaintenanceInterval <= 0 {
		d.MaintenanceInterval = 30 * time.Minute
	}
	if d.ShareOrigin == nil {
		d.ShareOrigin = func(r *http.Request) httpx.ShareOriginResolution {
			return httpx.ResolveShareOrigin("", httpx.RequestHost(r, d.TrustProxy), httpx.RequestProto(r, false, d.TrustProxy), 0, nil, false)
		}
	}
	s := &Service{Deps: d, wake: make(chan struct{}, 1)}
	s.registerKnowledge(mux)
	handle(mux, "POST /api/pages/{id}/transfer", s.handleTransfer)
	handle(mux, "POST /api/pages/{id}/purge", s.handlePurge)
	s.registerFiles(mux)
	s.registerShares(mux)
	s.registerAdmin(mux)
	return s
}

// Start resumes persisted jobs, including jobs interrupted by process exit.
func (s *Service) Start() {
	s.lifecycle.Lock()
	defer s.lifecycle.Unlock()
	if s.cancel != nil {
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	s.cancel = cancel
	s.done = make(chan struct{})
	go s.run(ctx)
}
func (s *Service) Stop() {
	s.lifecycle.Lock()
	defer s.lifecycle.Unlock()
	if s.cancel != nil {
		s.cancel()
		<-s.done
		s.cancel = nil
	}
}

func (s *Service) run(ctx context.Context) {
	defer close(s.done)
	purge := time.NewTimer(0)
	maintenance := time.NewTimer(s.MaintenanceInterval)
	defer purge.Stop()
	defer maintenance.Stop()
	paused := func() bool { return s.ImportActive != nil && s.ImportActive() }
	for {
		select {
		case <-ctx.Done():
			return
		case <-s.wake:
			purge.Reset(0)
		case <-purge.C:
			if paused() {
				purge.Reset(500 * time.Millisecond)
				continue
			}
			n, more, err := s.PurgeStep()
			if err != nil {
				log.Printf("workspace: purge: %v", err)
				purge.Reset(500 * time.Millisecond)
			} else if more {
				purge.Reset(s.PurgeDelay)
			} else if n > 0 {
				maintenance.Reset(min(s.MaintenanceInterval, 5*time.Second))
			}
		case <-maintenance.C:
			if paused() || s.PendingPurges() != 0 {
				maintenance.Reset(10 * time.Second)
				continue
			}
			if _, err := s.RunMaintenance(); err != nil {
				log.Printf("workspace: maintenance: %v", err)
			}
			maintenance.Reset(s.MaintenanceInterval)
		}
	}
}

// The service's callers already have a Store transaction for ordinary writes.
// A purge must remain available even when adding its tombstone marker would
// push an over-quota owner further over the limit.
func (s *Service) housekeeping(fn func(*sql.Tx) error) error {
	return s.Store.WithLock(func() error {
		tx, err := s.Store.DB.Begin()
		if err != nil {
			return err
		}
		defer tx.Rollback()
		if err := fn(tx); err != nil {
			return err
		}
		return tx.Commit()
	})
}

func externalScope(scope string) string {
	if strings.HasPrefix(scope, "user:") {
		return "personal"
	}
	return scope
}

func badInput() error    { return httpx.Fail(400, "请求参数无效。", "bad_request") }
func missingPage() error { return httpx.Fail(404, "页面不存在。", "not_found") }

// Reject unknown keys, wrong case, and explicit nulls in strict object schemas.
func strictObject(r *http.Request, dst any, allowEmpty bool, keys ...string) error {
	return strictObjectLimit(r, dst, 1<<20, allowEmpty, keys...)
}
func strictObjectLimit(r *http.Request, dst any, limit int64, allowEmpty bool, keys ...string) error {
	var raw json.RawMessage
	if err := httpx.ReadJSONOptional(r, limit, &raw); err != nil {
		return err
	}
	if len(raw) == 0 && allowEmpty {
		raw = json.RawMessage("{}")
	}
	var fields map[string]json.RawMessage
	if json.Unmarshal(raw, &fields) != nil || fields == nil {
		return badInput()
	}
	for k, v := range fields {
		if !slices.Contains(keys, k) || bytes.Equal(v, []byte("null")) {
			return badInput()
		}
	}
	if json.Unmarshal(raw, dst) != nil {
		return badInput()
	}
	return nil
}
