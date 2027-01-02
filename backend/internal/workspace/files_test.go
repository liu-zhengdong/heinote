package workspace

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
)

func fileRequest(t *testing.T, f *workspaceFixture, method, target string, body []byte, headers http.Header, status int) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(method, target, bytes.NewReader(body))
	req.Header.Set("X-User", "a")
	for k, v := range headers {
		req.Header[k] = v
	}
	rec := httptest.NewRecorder()
	f.Mux.ServeHTTP(rec, req)
	if rec.Code != status {
		t.Fatalf("%s %s: want %d got %d %.240s", method, target, status, rec.Code, rec.Body.String())
	}
	return rec
}

func TestFileSessions(t *testing.T) {
	t.Parallel()
	f := setupWorkspace(t)
	const part = 64 << 10
	data := append(bytes.Repeat([]byte{0x23, 0}, part/2), 1, 2, 3)
	created := f.request(t, "a", "POST", "/api/files/uploads", row{"name": "报告.pdf", "path": "files/a.pdf", "type": "application/pdf", "partSize": part, "size": len(data)}, 201)
	key := "/api/files/uploads/" + created["id"].(string)
	f.request(t, "b", "GET", key, nil, 403)
	f.request(t, "b", "DELETE", key, nil, 403)
	fileRequest(t, f, "PUT", key+"/parts/1", data[part:], nil, 200)
	fileRequest(t, f, "PUT", key+"/parts/1", data[part-1:], nil, 413)
	fileRequest(t, f, "PUT", key+"/parts/1", data[part+1:], nil, 400)
	fileRequest(t, f, "PUT", key+"/parts/2", data[part:], nil, 400)
	if failure := f.request(t, "a", "POST", key+"/complete", row{}, 400); failure["code"] != "incomplete_upload" {
		t.Fatal(failure)
	}
	status := f.request(t, "a", "GET", key, nil, 200)
	if fmt.Sprint(status["receivedParts"]) != "[1]" || status["scope"] != "personal" || status["totalParts"] != float64(2) {
		t.Fatal(status)
	}
	fileRequest(t, f, "PUT", key+"/parts/0", data[:part], nil, 200)
	// A resumed Agent upload must be auditable on the same SQLite commit.
	f.exec(t, "INSERT INTO tokens(id,user_id,hash,name,access,created_at) VALUES('writer','a',?,'test','write','today')", httpx.SHA256Hex("test"))
	hdr := http.Header{"Authorization": {"Bearer test"}}
	agentKey := strings.Replace(key, "/api/files/", "/api/v1/files/", 1)
	f.exec(t, "UPDATE tokens SET allowed_scopes='[\"unrelated\"]' WHERE id='writer'")
	fileRequest(t, f, "DELETE", agentKey, nil, hdr, 403)
	fileRequest(t, f, "POST", agentKey+"/complete", nil, hdr, 403)
	f.exec(t, "UPDATE tokens SET allowed_scopes=NULL WHERE id='writer'")
	done := fileRequest(t, f, "POST", agentKey+"/complete", nil, hdr, 201)
	var result row
	if err := json.Unmarshal(done.Body.Bytes(), &result); err != nil || result["owner"] != "a" || result["name"] != "报告.pdf" || result["size"] != float64(len(data)) {
		t.Fatal(result, err)
	}
	f.request(t, "a", "GET", key, nil, 404)
	var audited int
	if err := f.Store.DB.QueryRow("SELECT count(*) FROM token_events WHERE action='upload' AND token_id='writer' AND page_id='files/a.pdf'").Scan(&audited); err != nil || audited != 1 {
		t.Fatal(audited, err)
	}
	got := fileRequest(t, f, "GET", "/api/files/personal?path=files/a.pdf", nil, nil, 200)
	if !bytes.Equal(got.Body.Bytes(), data) {
		t.Fatal("assembled bytes changed after a rejected retry")
	}
}

func TestFileScopesAndCleanup(t *testing.T) {
	t.Parallel()
	f := setupWorkspace(t)
	f.exec(t, `INSERT INTO spaces VALUES('team','Team','a'); INSERT INTO members VALUES('team','a','owner'), ('team','b','editor'); UPDATE users SET storage_limit=100 WHERE id='a'`)
	makeSession := func(want int) row {
		return f.request(t, "b", "POST", "/api/files/uploads", row{"scope": "team", "size": 70}, want)
	}
	key := "/api/files/uploads/" + makeSession(201)["id"].(string)
	if denied := f.request(t, "a", "POST", "/api/files/uploads", row{"size": 40}, 413); denied["code"] != "quota_exceeded" {
		t.Fatal(denied)
	}
	f.exec(t, "UPDATE members SET role='viewer' WHERE user_id='b'")
	f.request(t, "b", "POST", key+"/complete", row{}, 403)
	f.request(t, "b", "DELETE", key, nil, 200)
	f.exec(t, "UPDATE members SET role='editor' WHERE user_id='b'")
	stale := makeSession(201)
	dir := filepath.Join(f.Store.Files.UploadsDir, stale["id"].(string))
	meta, err := readUploadMeta(dir)
	if err != nil {
		t.Fatal(err)
	}
	meta.ExpiresAt = 1
	raw, _ := json.Marshal(meta)
	if err = os.WriteFile(filepath.Join(dir, "meta.json"), raw, 0600); err != nil {
		t.Fatal(err)
	}
	if err = f.cleanupUploads(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatal("expired session not removed")
	}
	old := bytes.Repeat([]byte{1}, 60)
	next := bytes.Repeat([]byte{2}, 50)
	fileRequest(t, f, "PUT", "/api/files/personal?path=files/p", old, nil, 200)
	fileRequest(t, f, "PUT", "/api/files/personal?path=files/q", next, nil, 413)
	if _, err := os.Stat(f.Store.Files.BlobPath(httpx.SHA256BytesHex(next))); !os.IsNotExist(err) {
		t.Fatal("unreferenced blob survived quota rollback")
	}
	clone := row{"fromScope": "personal", "fromPath": "files/p", "toScope": "team"}
	f.request(t, "a", "POST", "/api/files/clone", clone, 200)
	f.request(t, "c", "POST", "/api/files/clone", row{"fromScope": "team", "fromPath": "files/p", "toScope": "personal"}, 403)
	if q := f.Store.Quota("user:a"); q.Used != 60 {
		t.Fatal(q)
	}
}

func TestDirectFilesAndInventory(t *testing.T) {
	t.Parallel()
	f := setupWorkspace(t)
	data := []byte("0123456789")
	target := "/api/v1/files/personal?path=files/clip.mp4"
	hdr := http.Header{"Content-Type": {"video/mp4; charset=binary"}}
	fileRequest(t, f, "PUT", target, data, hdr, 201)
	fileRequest(t, f, "PUT", target, []byte("different"), hdr, 409)
	fileRequest(t, f, "PUT", target, nil, hdr, 400)
	fileRequest(t, f, "PUT", "/api/v1/files/personal?path=files/../bad", data, nil, 400)
	minted := fileRequest(t, f, "PUT", "/api/v1/files/personal?name="+url.QueryEscape("测试.PNG"), []byte("abc"), nil, 201)
	if !strings.Contains(minted.Body.String(), "/file.PNG") {
		t.Fatal(minted.Body)
	}
	for _, tc := range []struct {
		value, body string
		status      int
	}{{"bytes=1-3", "123", 206}, {"bytes=-3", "789", 206}, {"bytes=6-", "6789", 206}, {"bytes=10-11", "", 416}, {"bytes=0-1,3-4", "", 416}} {
		got := fileRequest(t, f, "GET", target, nil, http.Header{"Range": {tc.value}}, tc.status)
		if got.Body.String() != tc.body {
			t.Fatal(tc, got.Body)
		}
	}
	got := fileRequest(t, f, "GET", target+"&download=1&name="+url.QueryEscape("演示"), nil, nil, 200)
	if !strings.Contains(got.Header().Get("Content-Disposition"), url.QueryEscape("演示.mp4")) {
		t.Fatal(got.Header())
	}
	fileRequest(t, f, "GET", target, nil, http.Header{"If-None-Match": {got.Header().Get("ETag")}}, 304)
	fileRequest(t, f, "PUT", "/api/files/personal?path=files/x.page", data, nil, 200)
	fileRequest(t, f, "PUT", "/api/files/personal?path=files/old.zip", data, nil, 200)
	f.exec(t, `INSERT INTO records VALUES
 ('user:a','pages','p','{"id":"p","title_content":[{"text":"项目"}]}'),
 ('user:a','blocks','1_p_x','{"id":"x","page":"p","file":{"path":"files/clip.mp4","name":"演示.mp4"}}'),
 ('user:a','versions','1_p_v','{"page":"p","part":0,"version":"v","payload":"{\"path\":\"files/o"}'),
 ('user:a','versions','1_p_v.part.1','{"page":"p","part":1,"version":"v","payload":"ld.zip\"}"}')`)
	media := f.request(t, "a", "GET", "/api/files/personal/list?category=media", nil, 200)
	item := media["items"].([]any)[0].(row)
	if media["totalBytes"] != float64(13) || media["totalCount"] != float64(3) || item["name"] != "演示.mp4" || item["pages"].([]any)[0].(row)["title"] != "项目" {
		t.Fatal(media)
	}
	old := f.request(t, "a", "GET", "/api/v1/files/personal/list?q=old", nil, 200)
	if old["items"].([]any)[0].(row)["onlyInHistory"] != true {
		t.Fatal(old)
	}
}

func TestConcurrentFileWriters(t *testing.T) {
	t.Parallel()
	f := setupWorkspace(t)
	const key = "/api/files/personal?path=files/same"
	var group sync.WaitGroup
	var status [4]int
	for i := range status {
		group.Go(func() {
			req := httptest.NewRequest("PUT", key, strings.NewReader(strconv.Itoa(i)))
			req.Header.Set("X-User", "a")
			rec := httptest.NewRecorder()
			f.Mux.ServeHTTP(rec, req)
			status[i] = rec.Code
		})
	}
	group.Wait()
	got := fileRequest(t, f, "GET", key, nil, nil, 200)
	for i, st := range status {
		want := 409
		if got.Body.String() == strconv.Itoa(i) {
			want = 200
		}
		if st != want {
			t.Fatal(status, got.Body)
		}
	}
}
