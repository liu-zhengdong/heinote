package main

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"time"
)

type activatePayload struct {
	Files []string `json:"files,omitempty"`
	URLs  []string `json:"urls,omitempty"`
}

type instanceInfo struct {
	Port  int    `json:"port"`
	Token string `json:"token"`
	PID   int    `json:"pid"`
}

type SingleInstance struct {
	baseDir  string
	lockFile *os.File
	server   *http.Server
}

func instanceLockPath(baseDir string) string {
	return filepath.Join(baseDir, "instance.lock")
}

func instanceInfoPath(baseDir string) string {
	return filepath.Join(baseDir, "instance.json")
}

// AcquireSingleInstance takes an OS file lock and opens a loopback activation
// endpoint. If another instance already holds the lock, it asks that instance
// to open the app window and returns (nil, true, nil).
func AcquireSingleInstance(baseDir string, onActivate func()) (*SingleInstance, bool, error) {
	return AcquireSingleInstanceWithLaunch(baseDir, nil, nil, func(_ []string, _ []string) {
		if onActivate != nil {
			onActivate()
		}
	})
}

// AcquireSingleInstanceWithFiles behaves like AcquireSingleInstance and also
// forwards any file paths passed on the command line to the already-running
// instance so opening a `.md` file imports and focuses it in the active app.
func AcquireSingleInstanceWithFiles(baseDir string, openFiles []string, onActivate func(files []string)) (*SingleInstance, bool, error) {
	return AcquireSingleInstanceWithLaunch(baseDir, openFiles, nil, func(files []string, _ []string) {
		if onActivate != nil {
			onActivate(files)
		}
	})
}

// AcquireSingleInstanceWithLaunch behaves like AcquireSingleInstance and forwards
// both file paths and `heinote://` URLs passed on the command line to the active instance.
func AcquireSingleInstanceWithLaunch(baseDir string, openFiles []string, openURLs []string, onActivate func(files []string, urls []string)) (*SingleInstance, bool, error) {
	if err := os.MkdirAll(baseDir, 0o755); err != nil {
		return nil, false, err
	}
	f, err := os.OpenFile(instanceLockPath(baseDir), os.O_CREATE|os.O_RDWR, 0o644)
	if err != nil {
		return nil, false, err
	}
	if err := tryLockFile(f); err != nil {
		_ = f.Close()
		_ = activateRunningInstanceWithLaunch(baseDir, openFiles, openURLs)
		return nil, true, nil
	}

	tokenBytes := make([]byte, 16)
	_, _ = rand.Read(tokenBytes)
	token := hex.EncodeToString(tokenBytes)

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		_ = unlockAndCloseFile(f)
		return nil, false, err
	}
	port := ln.Addr().(*net.TCPAddr).Port

	mux := http.NewServeMux()
	mux.HandleFunc("/activate", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.Header.Get("X-HeiNote-Token") != token {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		var payload activatePayload
		if r.Body != nil {
			_ = json.NewDecoder(io.LimitReader(r.Body, 64*1024)).Decode(&payload)
		}
		if onActivate != nil {
			go onActivate(payload.Files, payload.URLs)
		}
		w.WriteHeader(http.StatusNoContent)
	})
	srv := &http.Server{Handler: mux, ReadHeaderTimeout: 3 * time.Second}
	go func() { _ = srv.Serve(ln) }()

	infoBytes, _ := json.Marshal(instanceInfo{Port: port, Token: token, PID: os.Getpid()})
	_ = os.WriteFile(instanceInfoPath(baseDir), infoBytes, 0o600)

	return &SingleInstance{
		baseDir:  baseDir,
		lockFile: f,
		server:   srv,
	}, false, nil
}

func (s *SingleInstance) Close() {
	if s == nil {
		return
	}
	if s.server != nil {
		_ = s.server.Close()
	}
	_ = os.Remove(instanceInfoPath(s.baseDir))
	if s.lockFile != nil {
		_ = unlockAndCloseFile(s.lockFile)
	}
}

func activateRunningInstance(baseDir string) error {
	return activateRunningInstanceWithLaunch(baseDir, nil, nil)
}

func activateRunningInstanceWithFiles(baseDir string, files []string) error {
	return activateRunningInstanceWithLaunch(baseDir, files, nil)
}

func activateRunningInstanceWithLaunch(baseDir string, files []string, urls []string) error {
	raw, err := os.ReadFile(instanceInfoPath(baseDir))
	if err != nil {
		return err
	}
	var info instanceInfo
	if err := json.Unmarshal(raw, &info); err != nil || info.Port <= 0 || info.Token == "" {
		return fmt.Errorf("invalid instance info")
	}
	// Grant the already-running instance permission to take foreground focus
	// while this freshly launched process still holds Windows activation rights.
	allowSetForegroundWindow(info.PID)
	var body io.Reader
	hasPayload := len(files) > 0 || len(urls) > 0
	if hasPayload {
		encoded, _ := json.Marshal(activatePayload{Files: files, URLs: urls})
		body = bytes.NewReader(encoded)
	}
	client := &http.Client{
		Timeout:   2 * time.Second,
		Transport: &http.Transport{Proxy: nil},
	}
	req, err := http.NewRequest(http.MethodPost, fmt.Sprintf("http://127.0.0.1:%d/activate", info.Port), body)
	if err != nil {
		return err
	}
	req.Header.Set("X-HeiNote-Token", info.Token)
	if hasPayload {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	_ = resp.Body.Close()
	return nil
}
