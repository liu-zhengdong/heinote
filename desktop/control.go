package main

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// DesktopUpdateStatus is the JSON contract returned by the loopback desktop
// control server and relayed by the local Node backend to the authenticated
// desktop owner UI.
type DesktopUpdateStatus struct {
	Managed         bool   `json:"managed"`
	CurrentVersion  string `json:"currentVersion"`
	LauncherVersion string `json:"launcherVersion"`
	State           string `json:"state"` // idle | checking | downloading | ready | installer_required | applying | error
	Available       bool   `json:"available"`
	LatestVersion   string `json:"latestVersion,omitempty"`
	Mode            string `json:"mode,omitempty"` // hot_update | installer
	Staged          bool   `json:"staged"`
	Error           string `json:"error,omitempty"`
}

type DesktopControlHandlers struct {
	GetSecret        func() string
	GetStatus        func() DesktopUpdateStatus
	GetStagedDir     func() string
	TriggerCheck     func() DesktopUpdateStatus
	TriggerApply     func() (DesktopUpdateStatus, int)
	GetStorageStatus func() DesktopStorageStatus
	InspectStorage   func(targetDir string) DesktopStorageInspectResult
	PickStorageDir   func() DesktopStoragePickResult
	OpenStorageDir   func() error
	MigrateStorage   func(targetDir string) (any, int)
	LocalFiles       *LocalFilesManager
}

type DesktopControlServer struct {
	listener net.Listener
	server   *http.Server
	baseURL  string
}

func StartDesktopControlServer(handlers DesktopControlHandlers) (*DesktopControlServer, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}

	mux := http.NewServeMux()
	authorize := func(w http.ResponseWriter, r *http.Request) bool {
		host, _, err := net.SplitHostPort(strings.TrimSpace(r.RemoteAddr))
		if err != nil {
			host = strings.TrimSpace(r.RemoteAddr)
		}
		ip := net.ParseIP(host)
		if ip == nil || !ip.IsLoopback() {
			http.Error(w, "forbidden", http.StatusForbidden)
			return false
		}
		expected := ""
		if handlers.GetSecret != nil {
			expected = strings.TrimSpace(handlers.GetSecret())
		}
		provided := strings.TrimSpace(r.Header.Get("X-Desktop-Secret"))
		if len(expected) < 16 || len(provided) != len(expected) || subtle.ConstantTimeCompare([]byte(provided), []byte(expected)) != 1 {
			http.Error(w, "forbidden", http.StatusForbidden)
			return false
		}
		return true
	}

	writeJSON := func(w http.ResponseWriter, status int, payload any) {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(payload)
	}

	mux.HandleFunc("/desktop/update/status", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		if !authorize(w, r) {
			return
		}
		writeJSON(w, http.StatusOK, handlers.GetStatus())
	})

	mux.HandleFunc("/desktop/update/changelog", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		if !authorize(w, r) {
			return
		}
		stagedDir := ""
		if handlers.GetStagedDir != nil {
			stagedDir = strings.TrimSpace(handlers.GetStagedDir())
		}
		if stagedDir == "" {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		raw, err := os.ReadFile(filepath.Join(stagedDir, "changelog.json"))
		if err != nil || len(raw) == 0 || !json.Valid(raw) {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(raw)
	})

	mux.HandleFunc("/desktop/update/check", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		if !authorize(w, r) {
			return
		}
		writeJSON(w, http.StatusAccepted, handlers.TriggerCheck())
	})

	mux.HandleFunc("/desktop/update/apply", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		if !authorize(w, r) {
			return
		}
		status, code := handlers.TriggerApply()
		if code == 0 {
			code = http.StatusAccepted
		}
		writeJSON(w, code, status)
	})

	mux.HandleFunc("/desktop/storage/status", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		if !authorize(w, r) {
			return
		}
		if handlers.GetStorageStatus == nil {
			http.Error(w, "not supported", http.StatusNotFound)
			return
		}
		writeJSON(w, http.StatusOK, handlers.GetStorageStatus())
	})

	mux.HandleFunc("/desktop/storage/inspect", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		if !authorize(w, r) {
			return
		}
		if handlers.InspectStorage == nil {
			http.Error(w, "not supported", http.StatusNotFound)
			return
		}
		var body struct {
			TargetDir string `json:"targetDir"`
		}
		_ = json.NewDecoder(io.LimitReader(r.Body, 16384)).Decode(&body)
		writeJSON(w, http.StatusOK, handlers.InspectStorage(body.TargetDir))
	})

	mux.HandleFunc("/desktop/storage/pick", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		if !authorize(w, r) {
			return
		}
		if handlers.PickStorageDir == nil {
			http.Error(w, "not supported", http.StatusNotFound)
			return
		}
		writeJSON(w, http.StatusOK, handlers.PickStorageDir())
	})

	mux.HandleFunc("/desktop/storage/open", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		if !authorize(w, r) {
			return
		}
		if handlers.OpenStorageDir == nil {
			http.Error(w, "not supported", http.StatusNotFound)
			return
		}
		if err := handlers.OpenStorageDir(); err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
	})

	mux.HandleFunc("/desktop/storage/migrate", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		if !authorize(w, r) {
			return
		}
		if handlers.MigrateStorage == nil {
			http.Error(w, "not supported", http.StatusNotFound)
			return
		}
		var body struct {
			TargetDir string `json:"targetDir"`
		}
		_ = json.NewDecoder(io.LimitReader(r.Body, 16384)).Decode(&body)
		payload, code := handlers.MigrateStorage(body.TargetDir)
		if code == 0 {
			code = http.StatusAccepted
		}
		writeJSON(w, code, payload)
	})

	registerLocalFilesControlRoutes(mux, handlers.LocalFiles, authorize, writeJSON)

	srv := &http.Server{
		Handler:           mux,
		ReadHeaderTimeout: 5 * time.Second,
	}
	go func() {
		_ = srv.Serve(ln)
	}()

	return &DesktopControlServer{
		listener: ln,
		server:   srv,
		baseURL:  "http://" + ln.Addr().String(),
	}, nil
}

func (c *DesktopControlServer) URL() string {
	if c == nil {
		return ""
	}
	return c.baseURL
}

func (c *DesktopControlServer) Close() {
	if c == nil || c.server == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	_ = c.server.Shutdown(ctx)
}
