package federation

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

const appPath = "/api/v1/pages/a1/"
const appConn = appPath + "connections/up"
const appPublic = "/api/public/tok/apps/a1"

func appFixture(t *testing.T) *fixture {
	t.Helper()
	t.Setenv("WEBHOOK_ALLOWED_HOSTS", "")
	t.Setenv("WEBHOOK_ALLOW_PRIVATE_NET", "false")
	f := newFixture(t, func(d *Deps) {
		d.AppConfig.TickInterval = 10 * time.Millisecond
		d.AppConfig.LookupIP = func(ctx context.Context, host string) ([]netip.Addr, error) {
			return []netip.Addr{netip.MustParseAddr("203.0.113.3"), netip.MustParseAddr("127.0.0.1")}, nil
		}
	})
	f.exec(t, `INSERT INTO records VALUES
 ('user:a','pages','root','{"id":"root","kind":"document","title_content":[{"text":"总览"}]}'),
 ('user:a','pages','a1','{"id":"a1","kind":"app","parent_id":"root","app":{"enabled":"live","draft":"private","databases":[{"id":"d1","read":false,"write":true}]}}'),
 ('user:a','pages','outside','{"id":"outside","kind":"app","app":{"enabled":"outside"}}'),
 ('user:a','pages','d1','{"id":"d1","kind":"database","title_content":[{"text":"MR"}],"database":{"title_name":"标题","views":[{"id":"table","kind":"table","name":"Table"}],"properties":[{"id":"ext","type":"text","name":"外部 ID"},{"id":"owner","type":"text","name":"姓名"},{"id":"done","type":"checkbox","name":"完成"}]}}');
 INSERT INTO shares(id,token,user_id,scope,page_id,created_at) VALUES('s','tok','a','user:a','root','2026')`)
	return f
}

func TestAppProxyAndPolicy(t *testing.T) {
	// serial: appFixture mutates webhook env vars via t.Setenv
	f := appFixture(t)
	var hits atomic.Int32
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		if r.URL.Path == "/api/redirect" {
			w.Header().Set("Location", "/api/hidden")
			w.WriteHeader(302)
			return
		}
		if r.URL.Path == "/api/big" {
			_, _ = io.WriteString(w, strings.Repeat("z", 2<<20+1))
			return
		}
		if r.Header.Get("X-Api-Key") != "example-secret" || r.Header.Get("Cookie") != "" {
			t.Error("upstream header isolation")
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("X-Secret", "hidden")
		w.Header().Set("X-Page", "3")
		_ = json.NewEncoder(w).Encode(row{"path": r.URL.RequestURI(), "verb": r.Method})
	}))
	defer up.Close()
	for _, base := range []string{up.URL, "http://localhost", "http://[::ffff:127.0.0.1]/", "http://100.64.4.1"} {
		m := f.request(t, "a", "PUT", appConn, row{"baseUrl": base}, 400)
		if m["code"] != "webhook_ssrf_blocked" {
			t.Fatal(m)
		}
	}
	f.request(t, "a", "PUT", appConn, row{"baseUrl": "https://up.example.invalid/"}, 201)
	f.request(t, "a", "POST", appConn+"/fetch", row{}, 400)
	check(t, f.Store.SetBoolSetting("webhookAllowPrivateNet", true))
	for _, base := range []string{"http://169.254.169.254", "http://[fe80::1]", "http://metadata.google.internal"} {
		f.request(t, "a", "PUT", appConn, row{"baseUrl": base}, 400)
	}
	base := up.URL + "/api/"
	f.request(t, "a", "PUT", appConn, row{"baseUrl": base, "headers": row{"X-Api-Key": "example-secret"}, "cacheSeconds": 60, "methods": []string{"GET", "POST"}}, 200)
	updated := f.request(t, "a", "PUT", appConn, row{"baseUrl": base}, 200)
	if strings.Contains(fmt.Sprint(updated), "example-secret") || fmt.Sprint(updated["connection"].(row)["headerKeys"]) != "[X-Api-Key]" {
		t.Fatal("connection metadata leaked or dropped credentials")
	}
	f.request(t, "b", "GET", appPath+"connections", nil, 404)
	f.request(t, "a", "PUT", appConn, row{"baseUrl": "https://different.example.invalid"}, 400)
	for _, path := range []string{"../off", "//example.invalid/", "https://example.invalid/", "%2e%2e/admin", "%2e%2e%2fadmin", "a%5cb", "x\\y"} {
		f.request(t, "a", "POST", appConn+"/fetch", row{"path": path}, 400)
	}
	encodedOk := f.request(t, "a", "POST", appConn+"/fetch", row{"path": "projects/group%2Frepo/items"}, 200)
	if encodedOk["json"].(row)["path"] != "/api/projects/group%2Frepo/items" {
		t.Fatalf("encoded slash path mismatch: %v", encodedOk)
	}
	hits.Store(0)
	f.request(t, "a", "POST", appConn+"/fetch", row{"method": "DELETE"}, 403)
	if hits.Load() != 0 {
		t.Fatal("blocked request reached upstream")
	}
	first := f.request(t, "a", "POST", appConn+"/fetch", row{"headers": row{"X-Api-Key": "spoofed", "cookie": "fake"}, "path": "echo"}, 200)
	again := f.request(t, "a", "POST", appConn+"/fetch", row{"path": "echo"}, 200)
	if first["cached"] != false || again["cached"] != true || hits.Load() != 1 || first["headers"].(row)["x-page"] != "3" || first["headers"].(row)["x-secret"] != nil {
		t.Fatal(first, again)
	}
	f.request(t, "a", "POST", appConn+"/fetch", row{"path": "redirect"}, 502)
	if hits.Load() != 2 {
		t.Fatal("redirect followed")
	}
	f.request(t, "a", "POST", appConn+"/fetch", row{"path": "big"}, 502)
	f.request(t, "", "POST", appPublic+"/fetch", row{"connection": "up"}, 403)
	f.request(t, "a", "PUT", appConn, row{"baseUrl": base, "allowPublic": true}, 200)
	handshake := f.request(t, "", "GET", appPublic, nil, 200)
	if len(handshake["connections"].([]any)) != 1 || strings.Contains(fmt.Sprint(handshake), up.URL) || strings.Contains(fmt.Sprint(handshake), "X-Api-Key") {
		t.Fatal(handshake)
	}
	public := f.request(t, "", "POST", appPublic+"/fetch", row{"connection": "up", "path": "echo"}, 200)
	if public["cached"] != false || public["json"].(row)["path"] != "/api/echo" {
		t.Fatal(public)
	}
	personal := f.request(t, "", "POST", appPublic+"/fetch", row{"connection": "up", "path": "echo", "headers": row{"X-Client": "user A"}}, 200)
	if personal["cached"] != false {
		t.Fatal("cache must not mix personalized and public responses")
	}
	f.request(t, "a", "DELETE", appConn, nil, 200)
	f.request(t, "", "POST", appPublic+"/fetch", row{"connection": "up"}, 404)
}

func TestAppJobs(t *testing.T) {
	// serial: appFixture mutates webhook env vars via t.Setenv
	f := appFixture(t)
	check(t, f.Store.SetBoolSetting("webhookAllowPrivateNet", true))
	var data atomic.Value
	data.Store(`{"items":[{"key":"a"},{"key":"b","title":"B","done":true,"author":{"name":"Bob"}}]}`)
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = io.WriteString(w, data.Load().(string)) }))
	defer up.Close()
	f.request(t, "a", "PUT", appConn, row{"baseUrl": up.URL, "cacheSeconds": 120}, 201)
	const jobs = appPath + "sync-jobs"
	job := f.request(t, "a", "POST", jobs, row{"name": "同步", "connectionName": "up", "databaseId": "d1", "mapping": row{
		"keyPath": "key", "keyProp": "ext", "titlePath": "title", "itemsPath": "items", "pruneMissing": true, "fields": row{"owner": "author.name", "done": "done"}}}, 201)["job"].(row)
	id := job["id"].(string)
	url := jobs + "/" + id
	run := func(want string) {
		t.Helper()
		res := f.request(t, "a", "POST", url+"/run", nil, 200)
		if res["status"] != "ok" || !strings.Contains(res["summary"].(string), want) {
			t.Fatal(res)
		}
	}
	run("新增 2")
	query := func() row {
		return f.request(t, "", "POST", appPublic+"/data", row{"op": "rows.query", "args": row{"limit": 1000}}, 200)
	}
	rows := query()
	if rows["total"] != float64(2) || !strings.Contains(fmt.Sprint(rows["rows"]), "Bob") {
		t.Fatal(rows)
	}
	data.Store(`{"items":[{"key":"b","title":"B2","done":false},{"key":"c","title":"C"}]}`)
	run("新增 1 · 更新 1 · 关闭 1")
	run("无变更")
	data.Store(`{"unexpected":[]}`)
	if out := f.request(t, "a", "POST", url+"/run", nil, 200); out["status"] != "error" || query()["total"] != float64(2) {
		t.Fatal(out)
	}
	f.request(t, "a", "PATCH", url, row{"intervalMinutes": 2}, 200)
	data.Store(`{"items":[{"key":"c","title":"定时触发"}]}`)
	f.exec(t, "UPDATE app_sync_jobs SET next_run_at=NULL,last_status=NULL WHERE id=?", id)
	f.Start()
	deadline := time.Now().Add(5 * time.Second)
	for {
		var status string
		check(t, f.Store.DB.QueryRow("SELECT coalesce(last_status,'') FROM app_sync_jobs WHERE id=?", id).Scan(&status))
		if status != "" || time.Now().After(deadline) {
			if status != "ok" {
				t.Fatalf("scheduler: %s", status)
			}
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	f.Stop()
	if res := query(); res["total"] != float64(1) || !strings.Contains(fmt.Sprint(res["rows"]), "定时触发") {
		t.Fatal(res)
	}
	f.request(t, "a", "DELETE", url, nil, 200)
	if jobs := f.request(t, "a", "GET", jobs, nil, 200); len(jobs["jobs"].([]any)) != 0 {
		t.Fatal(jobs)
	}
}

func TestAppPublicRowsAndStream(t *testing.T) {
	// serial: appFixture mutates webhook env vars via t.Setenv
	f := appFixture(t)
	const endpoint = appPublic + "/data"
	f.request(t, "", "GET", "/api/public/tok/apps/outside", nil, 404)
	f.request(t, "", "POST", endpoint, row{"op": "schema", "args": row{"db": "other"}}, 403)
	schema := f.request(t, "", "POST", endpoint, row{"op": "schema"}, 200)
	server := httptest.NewServer(f.Mux)
	defer server.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, "GET", server.URL+appPublic+"/events", nil)
	check(t, err)
	resp, err := server.Client().Do(req)
	check(t, err)
	defer resp.Body.Close()
	reader := bufio.NewReader(resp.Body)
	event := func(want string) {
		t.Helper()
		line, err := reader.ReadString('\n')
		check(t, err)
		if line != "event: "+want+"\n" {
			t.Fatal(line)
		}
		data, err := reader.ReadString('\n')
		check(t, err)
		if strings.Contains(data, "访客") || want == "change" && !strings.Contains(data, `"databaseId":"d1"`) {
			t.Fatal(data)
		}
		_, err = reader.ReadString('\n')
		check(t, err)
	}
	event("ready")
	add := row{"op": "rows.create", "requestId": "create", "args": row{"baseRevision": schema["revision"], "title": "访客"}}
	created := f.request(t, "", "POST", endpoint, add, 201)
	if created["page"].(row)["created_by"] != "公开分享" {
		t.Fatal(created)
	}
	if retry := f.request(t, "", "POST", endpoint, add, 201); retry["id"] != created["id"] {
		t.Fatal("idempotency")
	}
	event("change")
	edit := row{"op": "rows.update", "requestId": "edit", "args": row{"databaseRevision": schema["revision"], "baseRevision": created["revision"], "rowId": created["id"], "title": "新标题"}}
	f.request(t, "", "POST", endpoint, edit, 200)
	f.exec(t, `UPDATE records SET value=json_set(value,'$.app.databases[0].write',json('false'),'$.app.databases[0].read',json('true')) WHERE id='a1'`)
	f.request(t, "", "POST", endpoint, add, 403)
	f.exec(t, "DELETE FROM shares")
	f.Store.Collab.NotifyScopeDelta("user:a")
	if _, err = io.ReadAll(resp.Body); err != nil {
		t.Fatal(err)
	}
	f.request(t, "", "GET", appPublic, nil, 404)
}
