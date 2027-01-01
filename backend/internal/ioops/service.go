// Package ioops owns the server's import queue, streaming exports, WebDAV
// scheduler and Typst cache. Stop the workers before closing their Store.
package ioops

import (
	"context"
	"net/http"
	"sync"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

type row = map[string]any
type Deps struct {
	Store             *store.Store
	Actor             func(*http.Request) (store.Actor, error)
	SessionUser       func(*http.Request) *store.User
	Admin             func(*http.Request) (*store.User, error)
	Audit             func(*http.Request, string, row)
	Hub               *collab.CollabHub
	AppVersion        string
	HTTPClient        *http.Client
	TypstDir          string
	BackupRetryDelays []time.Duration
}

type Service struct {
	Deps
	backupState
	typstState
	imports   pipeline
	exportMu  sync.Mutex
	exporting map[string]bool
	lifecycle sync.Mutex
	cancel    context.CancelFunc
	workers   sync.WaitGroup
}

func handle(m *http.ServeMux, pattern string, fn func(http.ResponseWriter, *http.Request) error) {
	m.HandleFunc(pattern, func(w http.ResponseWriter, r *http.Request) {
		if err := fn(w, r); err != nil {
			httpx.WriteError(w, err)
		}
	})
}

func Register(mux *http.ServeMux, d Deps) *Service {
	s := &Service{Deps: d, exporting: map[string]bool{}}
	s.imports.wake = make(chan struct{}, 1)
	s.imports.jobs = make(map[string]*importJob)
	mux.HandleFunc("GET /api/account/export", s.HandleExport)
	mux.HandleFunc("GET /api/v1/export", s.HandleExport)
	s.registerImports(mux)
	s.registerBackups(mux)
	s.registerTypst(mux)
	return s
}
func (s *Service) Start() {
	s.lifecycle.Lock()
	defer s.lifecycle.Unlock()
	if s.cancel != nil {
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	s.cancel = cancel
	s.restoreImports()
	s.workers.Go(func() { s.runImports(ctx) })
	s.workers.Go(func() { s.runBackups(ctx) })
}

func (s *Service) Stop() {
	s.lifecycle.Lock()
	defer s.lifecycle.Unlock()
	if s.cancel != nil {
		s.cancel()
		s.workers.Wait()
		s.cancel = nil
	}
}
func (s *Service) ImportActive() bool     { return s.imports.active.Load() }
func (s *Service) ImportCommitting() bool { return s.imports.committing.Load() }
func newID(prefix string) string {
	if prefix == "page" {
		return httpx.NewPageID()
	}
	return prefix + "_" + httpx.NewUUID()
}
