package backend_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/cookiejar"
	"testing"
	"time"

	"github.com/liu-zhengdong/heinote/backend"
)

type httpBenchEnv struct {
	srv       *backend.Server
	client    *http.Client
	hotPageID string
}

func setupHTTPBenchEnv(b *testing.B) *httpBenchEnv {
	b.Helper()
	srv, err := backend.Start(backend.Config{
		DataDir:          b.TempDir(),
		Host:             "127.0.0.1",
		Port:             0,
		AppVersion:       "0.1.161-bench",
		RegistrationOpen: true,
	})
	if err != nil {
		b.Fatalf("backend.Start: %v", err)
	}
	b.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = srv.Close(ctx)
	})

	jar, err := cookiejar.New(nil)
	if err != nil {
		b.Fatal(err)
	}
	client := &http.Client{Jar: jar, Timeout: 10 * time.Second}

	postJSON := func(path string, payload any) {
		raw, err := json.Marshal(payload)
		if err != nil {
			b.Fatal(err)
		}
		req, err := http.NewRequest("POST", srv.URL+path, bytes.NewReader(raw))
		if err != nil {
			b.Fatal(err)
		}
		req.Header.Set("Origin", srv.URL)
		req.Header.Set("Content-Type", "application/json")
		resp, err := client.Do(req)
		if err != nil {
			b.Fatalf("POST %s: %v", path, err)
		}
		_, _ = io.Copy(io.Discard, resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			b.Fatalf("POST %s: HTTP %d", path, resp.StatusCode)
		}
	}

	postJSON("/api/auth/register", map[string]any{
		"handle":      "bench",
		"displayName": "Bench User",
		"password":    "Bench-Password-2026!",
	})

	const hotPageID = "bench-hot-page"
	now := time.Now().UTC().Format(time.RFC3339Nano)
	writes := make([]map[string]any, 0, 1700)
	for i := 0; i < 300; i++ {
		pageID := hotPageID
		if i > 0 {
			pageID = fmt.Sprintf("bench-page-%04d", i)
		}
		kind := "document"
		if i%10 == 0 {
			kind = "memo"
		}
		writes = append(writes, map[string]any{
			"scope":      "personal",
			"collection": "pages",
			"id":         pageID,
			"action":     "put",
			"base":       nil,
			"value": map[string]any{
				"id":            pageID,
				"title_content": []any{map[string]any{"text": fmt.Sprintf("Benchmark Note %d Architecture Spec", i)}},
				"icon":          "",
				"kind":          kind,
				"created_at":    now,
				"updated_at":    now,
				"created_by":    "Bench User",
				"updated_by":    "Bench User",
			},
		})
		writes = append(writes, map[string]any{
			"scope":      "personal",
			"collection": "blocks",
			"id":         fmt.Sprintf("%d_%s_b0", len(pageID), pageID),
			"action":     "put",
			"base":       nil,
			"value": map[string]any{
				"id":      "b0",
				"page":    pageID,
				"kind":    "text",
				"order":   1024,
				"content": []any{map[string]any{"text": fmt.Sprintf("Paragraph %d discussing sqlite_trigram_query and semantic collaboration.", i)}},
			},
		})
	}
	for j := 1; j <= 200; j++ {
		bareID := fmt.Sprintf("b%04d", j)
		writes = append(writes, map[string]any{
			"scope":      "personal",
			"collection": "blocks",
			"id":         fmt.Sprintf("%d_%s_%s", len(hotPageID), hotPageID, bareID),
			"action":     "put",
			"base":       nil,
			"value": map[string]any{
				"id":      bareID,
				"page":    hotPageID,
				"kind":    "text",
				"order":   (j + 1) * 1024,
				"content": []any{map[string]any{"text": fmt.Sprintf("Hot page block %d with rich markdown content and sqlite_trigram_query token.", j)}},
			},
		})
	}
	for start := 0; start < len(writes); start += 150 {
		end := min(start+150, len(writes))
		postJSON("/api/records/batch", map[string]any{"writes": writes[start:end]})
	}

	// Warm up FTS5 search index before timing HTTP queries.
	req, _ := http.NewRequest("GET", srv.URL+"/api/v1/search?q=sqlite_trigram_query&limit=50", nil)
	resp, err := client.Do(req)
	if err != nil {
		b.Fatal(err)
	}
	_, _ = io.Copy(io.Discard, resp.Body)
	_ = resp.Body.Close()

	return &httpBenchEnv{srv: srv, client: client, hotPageID: hotPageID}
}

func runHTTPGetBench(b *testing.B, env *httpBenchEnv, path string) {
	b.Helper()
	url := env.srv.URL + path
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		resp, err := env.client.Get(url)
		if err != nil {
			b.Fatal(err)
		}
		n, err := io.Copy(io.Discard, resp.Body)
		_ = resp.Body.Close()
		if err != nil || resp.StatusCode != 200 || n < 100 {
			b.Fatalf("GET %s: status=%d bytes=%d err=%v", path, resp.StatusCode, n, err)
		}
	}
}

func BenchmarkHTTPListPages300(b *testing.B) {
	env := setupHTTPBenchEnv(b)
	runHTTPGetBench(b, env, "/api/records/personal/pages")
}

func BenchmarkHTTPLoadPageBlocks200(b *testing.B) {
	env := setupHTTPBenchEnv(b)
	runHTTPGetBench(b, env, "/api/records/personal/blocks?after=0&pages="+env.hotPageID+":0")
}

func BenchmarkHTTPCollabSnapshot200Blocks(b *testing.B) {
	env := setupHTTPBenchEnv(b)
	runHTTPGetBench(b, env, "/api/collaboration/personal/"+env.hotPageID)
}

func BenchmarkHTTPSearch300Pages(b *testing.B) {
	env := setupHTTPBenchEnv(b)
	runHTTPGetBench(b, env, "/api/v1/search?q=sqlite_trigram_query&limit=50")
}
