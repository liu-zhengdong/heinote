package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"time"
)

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
	if err := os.MkdirAll(baseDir, 0o755); err != nil {
		return nil, false, err
	}
	f, err := os.OpenFile(instanceLockPath(baseDir), os.O_CREATE|os.O_RDWR, 0o644)
	if err != nil {
		return nil, false, err
	}
	if err := tryLockFile(f); err != nil {
		_ = f.Close()
		_ = activateRunningInstance(baseDir)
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
		if onActivate != nil {
			go onActivate()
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
	raw, err := os.ReadFile(instanceInfoPath(baseDir))
	if err != nil {
		return err
	}
	var info instanceInfo
	if err := json.Unmarshal(raw, &info); err != nil || info.Port <= 0 || info.Token == "" {
		return fmt.Errorf("invalid instance info")
	}
	client := &http.Client{Timeout: 2 * time.Second}
	req, err := http.NewRequest(http.MethodPost, fmt.Sprintf("http://127.0.0.1:%d/activate", info.Port), nil)
	if err != nil {
		return err
	}
	req.Header.Set("X-HeiNote-Token", info.Token)
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	_ = resp.Body.Close()
	return nil
}
