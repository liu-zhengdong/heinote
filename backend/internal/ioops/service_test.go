package ioops

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
	"golang.org/x/text/encoding/simplifiedchinese"
)

type fixture struct {
	t *testing.T
	*Service
	mux *http.ServeMux
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	f := &fixture{t: t, mux: http.NewServeMux()}
	f.Service = Register(f.mux, Deps{Store: st, Actor: func(r *http.Request) (store.Actor, error) {
		u := store.User{ID: "a", Handle: "alice", DisplayName: "甲"}
		switch r.Header.Get("X-Actor") {
		case "other":
			u.ID = "b"
		case "agent":
			return store.Actor{User: u, TokenID: "agent", TokenAccess: "write", DisplayName: "助手"}, nil
		case "read":
			return store.Actor{User: u, TokenAccess: "read", TokenAllowedScopes: []string{"personal"}}, nil
		case "anon":
			return store.Actor{}, httpx.Fail(401, "未登录")
		}
		return store.Actor{User: u}, nil
	}})
	f.exec(`INSERT INTO users(id,handle,display_name,password,site_role) VALUES('a','alice','甲','','admin'),('b','bob','乙','','user');
 INSERT INTO tokens(id,hash,user_id,name,access,created_at) VALUES('agent','h','a','助手','write','t');
 INSERT INTO spaces VALUES('team','协作空间','a');
 INSERT INTO members VALUES('team','a','owner'),('team','b','viewer')`)
	f.Start()
	t.Cleanup(f.Stop)
	return f
}
func (f *fixture) exec(q string) {
	f.t.Helper()
	if _, err := f.Store.DB.Exec(q); err != nil {
		f.t.Fatal(err)
	}
}

func (f *fixture) call(who, method, url string, body any, want int) *httptest.ResponseRecorder {
	f.t.Helper()
	data, ok := body.([]byte)
	if !ok && body != nil {
		data, _ = json.Marshal(body)
	}
	r := httptest.NewRequest(method, url, bytes.NewReader(data))
	r.Header.Set("X-Actor", who)
	w := httptest.NewRecorder()
	f.mux.ServeHTTP(w, r)
	if w.Code != want {
		f.t.Fatalf("%s %s => %d want %d %.500s", method, url, w.Code, want, w.Body.String())
	}
	return w
}
func (f *fixture) json(who, method, url string, body any, want int) row {
	f.t.Helper()
	w := f.call(who, method, url, body, want)
	var d row
	if err := json.Unmarshal(w.Body.Bytes(), &d); err != nil {
		f.t.Fatal(err)
	}
	return d
}
func (f *fixture) wait(id string, want string) row {
	f.t.Helper()
	for end := time.Now().Add(30 * time.Second); time.Now().Before(end); {
		result := f.json("", "GET", "/api/v1/imports/"+id, nil, 200)
		if status := result["status"]; status == "done" || status == "failed" {
			if status != want {
				f.t.Fatalf("导入结果 %v", result)
			}
			if _, err := os.Stat(f.jobDir(id)); !os.IsNotExist(err) {
				f.t.Fatal("导入结束后仍有暂存文件", err)
			}
			return result
		}
		time.Sleep(time.Millisecond * 5)
	}
	f.t.Fatal("导入超时")
	return nil
}

func packet(t *testing.T, entries map[string]string) []byte {
	t.Helper()
	buf := &bytes.Buffer{}
	z := zip.NewWriter(buf)
	for name, body := range entries {
		dst, err := z.CreateHeader(&zip.FileHeader{Name: name, Method: zip.Store})
		if err != nil {
			t.Fatal(err)
		}
		if _, err = io.WriteString(dst, body); err != nil {
			t.Fatal(err)
		}
	}
	if err := z.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}
func (f *fixture) exported(who, query string) map[string]string {
	f.t.Helper()
	w := f.call(who, "GET", "/api/v1/export"+query, nil, 200)
	z, err := zip.NewReader(bytes.NewReader(w.Body.Bytes()), int64(w.Body.Len()))
	if err != nil {
		f.t.Fatal(err)
	}
	result := map[string]string{}
	for _, e := range z.File {
		src, err := e.Open()
		if err != nil {
			f.t.Fatal(err)
		}
		data, err := io.ReadAll(src)
		src.Close()
		if err != nil {
			f.t.Fatal(err)
		}
		if _, dup := result[e.Name]; dup || !validPath(e.Name) || e.Method != zip.Store {
			f.t.Fatal("ZIP 路径或存储方法错误", e.Name)
		}
		result[e.Name] = string(data)
	}
	return result
}

func TestImportExportRoundTrip(t *testing.T) {
	t.Parallel()
	f := newFixture(t)
	gbk, _ := simplifiedchinese.GBK.NewEncoder().String("测试笔记")
	body, _ := simplifiedchinese.GBK.NewEncoder().String("测试笔记\r\n\n# 原样\n")
	inputs := map[string]map[string]string{
		"folder": {"project/src/init.sql": "SELECT 1;\n", "project/文本.txt": body, "project/guide.md": "# guide\n\n- 父项\n  - 子项", "project/no.txt": "a\x00b",
			"project/page.html": "<html><body><h2>标题</h2><p>段落</p></body></html>", "project/.git/a.txt": "未导入"},
		"notion":   {"资料/" + gbk + " [abc123456789].md": "# 测试笔记\n\n内容"},
		"obsidian": {"Vault/索引.md": "[[目标]]\n\n![[pic.png]]", "Vault/目标.md": "# 目标\n\n正文", "Vault/pic.png": "image"},
	}
	for source, files := range inputs {
		created := f.json("", "POST", "/api/account/import/"+source, packet(t, files), 202)
		id := created["id"].(string)
		job := f.wait(id, "done")
		f.call("other", "GET", "/api/account/import/"+id, nil, 404)
		if source == "folder" && job["result"].(row)["skippedFiles"] != float64(1) {
			t.Fatal(job)
		}
	}
	out := f.exported("read", "")
	const base = "个人笔记/pages/project/"
	if out[base+"src/init.sql"] != "SELECT 1;" || out[base+"文本.txt"] != "测试笔记\n\n# 原样" || !strings.Contains(out[base+"page.md"], "## 标题") {
		t.Fatalf("文件内容错误 %v", out)
	}
	if strings.Contains(out["个人笔记/records.json"], "未导入") || strings.Contains(out["export.json"], "协作空间") {
		t.Fatal("范围错误")
	}
	var notion, linked, picture bool
	for name, data := range out {
		if strings.HasSuffix(name, "/测试笔记.md") && strings.Contains(data, "内容") {
			notion = true
		}
		if strings.HasSuffix(name, "/索引.md") && strings.Contains(data, "[[目标]]") && strings.Contains(data, "../../attachments/files/") {
			linked = true
		}
		if strings.HasSuffix(name, "/pic.png") && data == "image" {
			picture = true
		}
	}
	if !notion || !linked || !picture {
		t.Fatalf("Notion=%v 双链=%v 附件=%v %v", notion, linked, picture, out)
	}
	f.call("anon", "GET", "/api/account/export", nil, 401)
	f.call("read", "GET", "/api/v1/export?space=team", nil, 403)
	f.call("", "GET", "/api/v1/export?weird=yes", nil, 400)
	if z := f.exported("", "?space=team"); strings.Contains(z["export.json"], "个人笔记") || z["空间-协作空间/records.json"] == "" {
		t.Fatal(z)
	}
}

func TestChunkResume(t *testing.T) {
	t.Parallel()
	f := newFixture(t)
	data := packet(t, map[string]string{"v/a.md": strings.Repeat("x", 4400)})
	const base = "/api/v1/imports"
	spec := row{"source": "obsidian", "totalBytes": len(data), "partSize": 1024, "sha256": httpx.SHA256BytesHex(data)}
	f.call("read", "POST", base, spec, 403)
	created := f.json("agent", "POST", base, spec, 201)
	id := created["id"].(string)
	url := base + "/" + id
	if created["sha256"] != nil || created["archivePath"] != nil || created["targetScope"] != "personal" {
		t.Fatal(created)
	}
	f.call("other", "PUT", url+"/parts/0", data[:1024], 403)
	f.call("agent", "PUT", url+"/parts/0", data[:6], 400)
	put := func(i int) {
		f.call("agent", "PUT", fmt.Sprintf("%s/parts/%d", url, i), data[i*1024:min(len(data), (i+1)*1024)], 200)
	}
	put(0)
	put(0)
	if d := f.json("agent", "POST", url+"/complete", nil, 400); d["code"] != "incomplete_parts" || len(d["missingParts"].([]any)) != 4 {
		t.Fatal(d)
	}
	f.Stop()
	f.Start()
	if d := f.json("agent", "GET", url, nil, 200); d["uploadedBytes"] != float64(1024) || len(d["receivedParts"].([]any)) != 1 {
		t.Fatal(d)
	}
	var wg sync.WaitGroup
	for _, i := range []int{4, 2, 1, 3, 2} {
		wg.Go(func() { put(i) })
	}
	wg.Wait()
	f.call("agent", "PUT", url+"/parts/0", make([]byte, 1024), 200)
	if d := f.json("agent", "POST", url+"/complete", nil, 400); d["code"] != "checksum_mismatch" {
		t.Fatal(d)
	}
	put(0)
	f.call("agent", "POST", url+"/complete", nil, 202)
	f.wait(id, "done")
	f.call("agent", "POST", url+"/complete", nil, 202)
	var n int
	if err := f.Store.DB.QueryRow("SELECT COUNT(*) FROM token_events WHERE action='import' AND token_id='agent'").Scan(&n); err != nil || n != 1 {
		t.Fatal(n, err)
	}
	f.call("agent", "POST", url+"/dismiss", nil, 200)
	if d := f.json("agent", "GET", base, nil, 200); len(d["jobs"].([]any)) != 0 {
		t.Fatal(d)
	}
}

func TestImportRollback(t *testing.T) {
	t.Parallel()
	f := newFixture(t)
	f.exec(`CREATE TRIGGER interrupt_import BEFORE INSERT ON files BEGIN SELECT RAISE(ABORT,'break'); END`)
	data := packet(t, map[string]string{"v/a.md": "![[p.png]]", "v/p.png": "image"})
	const route = "/api/account/import/obsidian"
	j := f.json("", "POST", route, data, 202)
	f.wait(j["id"].(string), "failed")
	var n int
	if err := f.Store.DB.QueryRow("SELECT (SELECT count(*) FROM records)+(SELECT count(*) FROM files)").Scan(&n); err != nil || n != 0 {
		t.Fatal(n, err)
	}
	if _, err := os.Stat(f.Store.Files.BlobPath(httpx.SHA256Hex("image"))); !os.IsNotExist(err) {
		t.Fatal(err)
	}
	for _, bad := range []string{"../x.md", "C:\\foo.md", "a/../x.md", "/x.md"} {
		created := f.json("", "POST", route, packet(t, map[string]string{bad: "x"}), 202)
		if job := f.wait(created["id"].(string), "failed"); !strings.Contains(job["error"].(string), "路径") {
			t.Fatal(job)
		}
	}
	if dirs, err := os.ReadDir(filepath.Join(f.Store.DataDir, "imports")); err != nil || len(dirs) > 0 {
		t.Fatal(dirs, err)
	}
}

func TestImportKnowledgeAndRevocation(t *testing.T) {
	t.Parallel()
	f := newFixture(t)
	f.exec(`INSERT INTO knowledge_bases(space_id,home_page_id,description,archived,sort,revision,created_at) VALUES('team','home','',0,'manual',1,'t');
 INSERT INTO records(scope,collection,id,value) VALUES('team','pages','home','{"id":"home","kind":"document","title_content":[{"text":"首页"}],"share_space_id":"team"}')`)
	data := packet(t, map[string]string{"v/topic.md": "![[img.png]]", "v/img.png": "test"})
	spec := row{"spaceId": "team", "source": "obsidian", "totalBytes": len(data)}
	const base = "/api/v1/imports"
	f.call("other", "POST", base, spec, 403)
	makeJob := func() string {
		j := f.json("agent", "POST", base, spec, 201)
		if j["parentId"] != "home" {
			t.Fatal(j)
		}
		id := j["id"].(string)
		f.call("agent", "PUT", base+"/"+id+"/parts/0", data, 200)
		return id
	}
	id := makeJob()
	f.call("other", "GET", base+"/"+id, nil, 404)
	f.exec(`UPDATE records SET value=json_set(value,'$.shelved',json('true')) WHERE id='home'`)
	f.call("agent", "POST", base+"/"+id+"/complete", nil, 409)
	f.exec(`UPDATE records SET value=json_remove(value,'$.shelved') WHERE id='home'; UPDATE tokens SET allowed_scopes='["personal"]'`)
	f.call("agent", "POST", base+"/"+id+"/complete", nil, 403)
	f.exec("UPDATE tokens SET allowed_scopes=NULL")
	f.call("agent", "POST", base+"/"+id+"/complete", nil, 202)
	job := f.wait(id, "done")
	if job["result"].(row)["parentPageId"] != "home" {
		t.Fatal(job)
	}
	files := f.exported("", "?space=team")
	if !strings.Contains(files["空间-协作空间/pages/首页/topic.md"], "img.png") || !strings.Contains(files["空间-协作空间/records.json"], `"space":"team"`) {
		t.Fatal(files)
	}
	id = makeJob()
	f.call("", "DELETE", base+"/"+id, nil, 200)
	f.wait(id, "failed")
}

func TestImportOneNoteCommit(t *testing.T) {
	t.Parallel()
	f := newFixture(t)
	data, err := os.ReadFile(oneFixture("sample-notebook.onepkg"))
	if err != nil {
		t.Fatal(err)
	}
	const base = "/api/v1/imports"
	job := f.json("agent", "POST", base, row{"source": "onenote", "totalBytes": len(data), "title": "样例", "mode": "auto"}, 201)
	id := job["id"].(string)
	f.call("agent", "PUT", base+"/"+id+"/parts/0", data, 200)
	f.call("agent", "POST", base+"/"+id+"/complete", nil, 202)
	report := f.wait(id, "done")["result"].(row)
	var pages, files, ink int
	if err = f.Store.DB.QueryRow(`SELECT (SELECT count(*) FROM records WHERE collection='pages'),(SELECT count(*) FROM files),(SELECT count(*) FROM records WHERE json_extract(value,'$.kind')='canvas_ink')`).Scan(&pages, &files, &ink); err != nil {
		t.Fatal(err)
	}
	if float64(pages) != report["pages"] || float64(files) != report["attachments"] || files < 3 || ink < 1 {
		t.Fatal(report, pages, files, ink)
	}
	t.Logf("SQLite pages=%d files=%d ink=%d", pages, files, ink)
}

type pausedOutput struct {
	*httptest.ResponseRecorder
	entered, release chan struct{}
	once             sync.Once
}

func (p *pausedOutput) Write(data []byte) (int, error) {
	p.once.Do(func() { close(p.entered); <-p.release })
	return p.ResponseRecorder.Write(data)
}

func TestExportIsolationAndBackpressure(t *testing.T) {
	t.Parallel()
	f := newFixture(t)
	f.exec(`INSERT INTO records(scope,collection,id,value) VALUES
 ('user:a','versions','v1','{"page":"a","stamp":9007199254740993}'),
 ('user:a','versions','v2','{"page":"d","payload":"清理历史"}'),
 ('user:a','pages','a','{"id":"a","kind":"document","title_content":[{"text":"文档"}]}'),
 ('user:a','pages','b','{"id":"b","kind":"document","parent_id":"a","archived":true,"title_content":[{"text":"回收"}]}'),
 ('user:a','pages','c','{"id":"c","kind":"document","purging":true,"title_content":[{"text":"清理中"}]}'),
 ('user:a','pages','d','{"id":"d","kind":"document","parent_id":"c","title_content":[{"text":"清理子页"}]}'),
 ('user:a','pages','e','{"id":"e","kind":"document","title_content":[{"text":"文档"}]}')`)
	z := f.exported("", "")
	if raw := z["个人笔记/records.json"]; !json.Valid([]byte(raw)) || !strings.Contains(raw, "9007199254740993") {
		t.Fatal(raw)
	}
	if z["个人笔记/trash/pages/文档/回收.md"] == "" || z["个人笔记/pages/文档 (2).md"] == "" || strings.Contains(z["个人笔记/records.json"], "清理") {
		t.Fatal(z)
	}
	wait := &pausedOutput{httptest.NewRecorder(), make(chan struct{}), make(chan struct{}), sync.Once{}}
	var wg sync.WaitGroup
	wg.Go(func() { f.mux.ServeHTTP(wait, httptest.NewRequest("GET", "/api/account/export", nil)) })
	defer func() { close(wait.release); wg.Wait() }()
	select {
	case <-wait.entered:
	case <-time.After(3 * time.Second):
		t.Fatal("stream did not start")
	}
	f.call("", "GET", "/api/v1/export", nil, 429)
	f.call("other", "GET", "/api/v1/export", nil, 200)
}

func TestUploadCapacityAndExpiry(t *testing.T) {
	t.Parallel()
	f := newFixture(t)
	const base = "/api/v1/imports"
	spec := row{"source": "folder", "totalBytes": 2048, "partSize": 1024}
	var ids []string
	for range 3 {
		created := f.json("", "POST", base, spec, 201)
		ids = append(ids, created["id"].(string))
	}
	f.call("", "POST", base, spec, 429)
	f.Stop()
	if _, err := f.Store.DB.Exec("UPDATE import_jobs SET created=0 WHERE id=?", ids[1]); err != nil {
		t.Fatal(err)
	}
	f.Start()
	f.wait(ids[1], "failed")
	f.call("", "POST", base, spec, 201)
	f.exec("UPDATE users SET storage_limit=4096 WHERE id='b'")
	f.call("other", "POST", base, row{"source": "folder", "totalBytes": 8192}, 413)
	f.call("other", "POST", base, row{"source": "notion", "totalBytes": 2048, "keepRootFolder": false}, 400)
}
