package workspace

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
)

func TestAdminLifecycle(t *testing.T) {
	t.Parallel()
	var cleared string
	f := setupWorkspace(t, func(d *Deps) { d.OnPasswordReset = func(handle string) { cleared = handle } })
	path := "/api/admin/users"
	f.request(t, "b", "GET", path, nil, 403)
	f.request(t, "a", "PATCH", path+"/a", row{"disabled": true}, 409)
	f.request(t, "a", "PATCH", path+"/a", row{"siteRole": "user"}, 409)
	create := f.request(t, "a", "POST", path, row{"handle": " Alice ", "displayName": "Alice"}, 201)
	user := create["user"].(row)
	if user["handle"] != "alice" || user["hasPassword"] != true || len(create["tempPassword"].(string)) != 16 {
		t.Fatal("unexpected user")
	}
	id := user["id"].(string)
	path += "/" + id
	session := func() {
		f.exec(t, "INSERT INTO sessions(hash,user_id,expires) VALUES(?,?,?)", httpx.SHA256Hex("test"), id, time.Now().Add(time.Hour).UnixMilli())
	}
	session()
	if revoked := f.request(t, "a", "POST", path+"/revoke-sessions", nil, 200); revoked["revokedCount"] != float64(1) {
		t.Fatal(revoked)
	}
	session()
	reset := f.request(t, "a", "POST", path+"/reset-password", row{}, 200)
	var encoded string
	workspaceCheck(t, f.Store.DB.QueryRow("SELECT password FROM users WHERE id=?", id).Scan(&encoded))
	if cleared != "alice" || reset["revokedSessions"] != float64(1) || !httpx.PasswordMatches(reset["tempPassword"].(string), encoded) {
		t.Fatal("reset failed")
	}
	ws := f.socket(t, id)
	ctx, cancel := context.WithTimeout(t.Context(), 4*time.Second)
	defer cancel()
	if got := f.request(t, "a", "PATCH", path, row{"disabled": true}, 200); got["disabled"] != true || got["disabledAt"] == nil || got["activeSessions"] != float64(0) {
		t.Fatal(got)
	}
	if _, _, err := ws.conn.Read(ctx); websocket.CloseStatus(err) != websocket.StatusPolicyViolation {
		t.Fatal(err)
	}
	f.request(t, "a", "PATCH", path, row{"disabled": false}, 200)
	req := httptest.NewRequest("GET", "/api/admin/audit-logs?action=user.", nil)
	req.Header.Set("X-User", "a")
	w := httptest.NewRecorder()
	f.Mux.ServeHTTP(w, req)
	var logs []row
	workspaceCheck(t, json.Unmarshal(w.Body.Bytes(), &logs))
	if len(logs) != 5 || logs[0]["action"] != "user.enable" || strings.Contains(w.Body.String(), encoded) || strings.Contains(w.Body.String(), reset["tempPassword"].(string)) {
		t.Fatal("audit mismatch")
	}
}

func TestAdminReadAndSettings(t *testing.T) {
	t.Parallel()
	f := setupWorkspace(t)
	f.exec(t, `INSERT INTO tokens(id,hash,user_id,name,access,created_at,webhook_secret) VALUES('test',?,'a','ops','read',?,'private-data')`, httpx.SHA256Hex("ops"), httpx.NowISO())
	f.exec(t, `INSERT INTO spaces VALUES('team','Team','a');INSERT INTO members VALUES('team','a','owner');
 INSERT INTO knowledge_bases VALUES('team','home','',0,'manual',1,'2026-01-01',NULL)`)
	get := func(path string, want int) string {
		t.Helper()
		r := httptest.NewRequest("GET", path, nil)
		r.Header.Set("Authorization", "Bearer ops")
		w := httptest.NewRecorder()
		f.Mux.ServeHTTP(w, r)
		if w.Code != want || strings.Contains(w.Body.String(), "private-data") {
			t.Fatalf("%s got %d", path, w.Code)
		}
		return w.Body.String()
	}
	if !strings.Contains(get("/api/v1/admin/overview", 403), "admin_read_required") {
		t.Fatal("missing permission code")
	}
	f.exec(t, "UPDATE tokens SET admin_read=1")
	for _, name := range []string{"overview", "analytics", "users", "users/a", "teams", "teams/team", "settings", "audit-logs"} {
		get("/api/v1/admin/"+name, 200)
	}
	get("/api/admin/users", 403)
	f.exec(t, "UPDATE tokens SET admin_read=0")
	get("/api/v1/admin/overview", 403)
	f.request(t, "a", "PATCH", "/api/admin/settings", row{"registrationOpen": false, "webhookAllowPrivateNet": true}, 200)
	if f.Store.GetBoolSetting("registrationOpen", true) || !f.Store.GetBoolSetting("webhookAllowPrivateNet", false) {
		t.Fatal("settings did not persist")
	}
	about := f.request(t, "a", "GET", "/api/admin/about", nil, 200)
	if !strings.HasPrefix(about["repository"].(string), "https://") {
		t.Fatal(about)
	}
}

func TestAdminQuotaAndAnalytics(t *testing.T) {
	t.Parallel()
	f := setupWorkspace(t)
	path := "/api/admin/quota-settings"
	before := f.request(t, "a", "GET", path, nil, 200)
	preview := f.request(t, "a", "POST", path+"/preview", row{"key": "personal", "value": 8000}, 200)
	if preview["affected"] != float64(3) {
		t.Fatal(preview)
	}
	update := row{"key": "personal", "value": 8000, "base": before}
	saved := f.request(t, "a", "PUT", path, update, 200)
	if saved["personalStorageBytes"] != float64(8000) {
		t.Fatal(saved)
	}
	f.request(t, "a", "PUT", path, update, 409)
	f.exec(t, "UPDATE users SET site_role='admin' WHERE id='c'")
	codes := make(chan int, 2)
	for _, uid := range []string{"a", "c"} {
		go func() {
			req := httptest.NewRequest("PATCH", "/api/admin/users/b/limits", strings.NewReader(`{"storageLimit":15000,"base":{"storageLimit":null,"teamCreationLimit":null}}`))
			req.Header.Set("X-User", uid)
			w := httptest.NewRecorder()
			f.Mux.ServeHTTP(w, req)
			codes <- w.Code
		}()
	}
	a, b := <-codes, <-codes
	if !(a == 200 && b == 409 || a == 409 && b == 200) {
		t.Fatal(a, b)
	}
	restored := f.request(t, "a", "PATCH", "/api/admin/users/b/limits", row{"storageLimit": nil, "base": row{"storageLimit": 15000, "teamCreationLimit": nil}}, 200)
	if restored["storageSource"] != "default" {
		t.Fatal(restored)
	}
	f.exec(t, `INSERT INTO spaces VALUES('team','Team','a'),('shared','Shared','b');INSERT INTO members VALUES('team','a','owner');
 INSERT INTO knowledge_bases VALUES('team','home','',0,'manual',1,'2026-01-01',NULL);
 INSERT INTO records VALUES('team','pages','home','{"kind":"document"}'),('user:b','pages','note','{"kind":"memo"}');
 INSERT INTO files VALUES('team','d/report.pdf','application/pdf',2000,'doc',NULL),
 ('user:b','test.png','image/png',1000,'pic',NULL),('shared','test.png','image/png',1000,'pic',NULL)`)
	path = "/api/admin/teams/team"
	team := f.request(t, "a", "PATCH", path, row{"archived": true, "ownerId": "b"}, 200)
	if team["archived"] != true || team["memberCount"] != float64(2) || team["ownerId"] != "b" {
		t.Fatal(team)
	}
	f.request(t, "a", "PATCH", path+"/limits", row{"storageLimit": 4000, "base": row{"storageLimit": nil}}, 200)
	f.request(t, "a", "PATCH", path+"/limits", row{"storageLimit": 4500, "base": row{"storageLimit": nil}}, 409)
	assets := f.request(t, "a", "GET", path, nil, 200)["assets"].(row)
	if assets["fileBytes"] != float64(2000) || assets["documents"] != float64(1) {
		t.Fatal(assets)
	}
	user := f.request(t, "a", "GET", "/api/admin/users/b", nil, 200)["user"].(row)
	if user["storageBytes"] != float64(f.Store.Quota("user:b").Used) || user["fileCount"] != float64(2) {
		t.Fatal(user)
	}
	stats := f.request(t, "a", "GET", "/api/admin/analytics?days=7", nil, 200)
	storage := stats["storageBreakdown"].(row)
	if len(stats["activitySeries"].([]any)) != 7 || storage["filesBytes"] != float64(3000) || storage["largestFiles"].([]any)[0].(row)["fileName"] != "report.pdf" {
		t.Fatal(stats)
	}
}
