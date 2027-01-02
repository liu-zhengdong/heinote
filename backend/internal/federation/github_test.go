package federation

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
)

const githubPath = "/api/auth/github"

// The local provider binds each code to the S256 challenge that arrived
// at authorization. It never accepts a cleartext verifier as a challenge.
func githubStub(t *testing.T, gate func()) func(*Deps) {
	t.Helper()
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/token":
			if gate != nil {
				gate()
			}
			id, want, _ := strings.Cut(r.FormValue("code"), ".")
			sum := sha256.Sum256([]byte(r.FormValue("code_verifier")))
			if r.Method != "POST" || r.FormValue("client_id") != "notes" || r.FormValue("client_secret") != "test-secret" ||
				base64.RawURLEncoding.EncodeToString(sum[:]) != want || r.FormValue("redirect_uri") != "http://example.com"+githubPath+"/callback" {
				w.WriteHeader(400)
				return
			}
			if id == "redirect" {
				http.Redirect(w, r, "/user", 302)
				return
			}
			httpx.WriteJSON(w, 200, row{"access_token": id})
		case "/user":
			id, err := strconv.Atoi(strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer "))
			if err != nil || r.UserAgent() != "HeiNote" || r.Method != "GET" {
				w.WriteHeader(401)
				return
			}
			httpx.WriteJSON(w, 200, row{"id": id, "login": "gh" + strconv.Itoa(id), "name": " Octo Cat "})
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(provider.Close)
	return func(d *Deps) {
		d.GitHub = &GitHubConfig{ClientID: "notes", ClientSecret: "test-secret", Endpoints: &GitHubEndpoints{provider.URL + "/authorize", provider.URL + "/token", provider.URL + "/user"}}
	}
}

func githubDo(f *fixture, r *http.Request) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	f.Mux.ServeHTTP(w, r)
	return w
}

func githubBegin(t *testing.T, f *fixture, id, user, query string, session *http.Cookie) *http.Request {
	t.Helper()
	path, method := githubPath, "GET"
	if user != "" || session != nil {
		path, method = path+"/link", "POST"
	}
	r := httptest.NewRequest(method, path+query, nil)
	r.Header.Set("X-User", user)
	if session != nil {
		r.AddCookie(session)
	}
	w := githubDo(f, r)
	dest := w.Header().Get("Location")
	if method == "POST" {
		var result row
		check(t, json.Unmarshal(w.Body.Bytes(), &result))
		dest, _ = result["url"].(string)
	}
	auth, err := url.Parse(dest)
	check(t, err)
	params := auth.Query()
	if auth.Path != "/authorize" || params.Get("code_challenge_method") != "S256" || params.Get("scope") != "" || params.Get("state") == "" || len(w.Result().Cookies()) != 1 {
		t.Fatalf("authorization failed %d", w.Code)
	}
	browser := w.Result().Cookies()[0]
	if browser.Path != githubPath || !browser.HttpOnly || browser.SameSite != http.SameSiteLaxMode || browser.MaxAge != 600 {
		t.Fatal("browser binding")
	}
	back := httptest.NewRequest("GET", githubPath+"/callback?state="+params.Get("state")+"&code="+id+"."+params.Get("code_challenge"), nil)
	back.Header.Set("Sec-Fetch-Site", "cross-site")
	back.Header.Set("X-User", user)
	back.AddCookie(browser)
	if session != nil {
		back.AddCookie(session)
	}
	return back
}

func githubRedirect(t *testing.T, w *httptest.ResponseRecorder, dest string) {
	t.Helper()
	if w.Code != 302 || w.Header().Get("Location") != dest {
		t.Fatalf("wanted %s, got %d %s", dest, w.Code, w.Header().Get("Location"))
	}
}

func TestGitHubIdentityAndCollision(t *testing.T) {
	t.Parallel()
	f := newFixture(t, githubStub(t, nil))
	f.exec(t, "UPDATE users SET handle='gh12',password='present' WHERE id='a'")
	const join = "/s/abcdefgh?join=1"
	r := githubBegin(t, f, "12", "", "?share_join=abcdefgh", nil)
	foreign := r.Clone(r.Context())
	foreign.Header.Del("Cookie")
	githubRedirect(t, githubDo(f, foreign), "/?github=invalid_request")
	reply := githubDo(f, r)
	u, err := url.Parse(reply.Header().Get("Location"))
	check(t, err)
	ticket := u.Query().Get("github_signup")
	if ticket == "" || len(reply.Result().Cookies()) != 0 {
		t.Fatal("expected signup collision")
	}
	githubRedirect(t, reply, join+"&github_signup="+ticket)
	githubRedirect(t, githubDo(f, r), "/?github=invalid_request")
	path := githubPath + "/signup"
	f.request(t, "", "GET", path+"?ticket="+ticket, nil, 400)
	call := func(method string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, path+"?ticket="+ticket, strings.NewReader(`{"ticket":"`+ticket+`"}`))
		req.Header.Set("Cookie", r.Header.Get("Cookie"))
		return githubDo(f, req)
	}
	if recv := call("GET"); recv.Code != 200 || !strings.Contains(recv.Body.String(), "Octo Cat") {
		t.Fatal(recv.Body)
	}
	done := call("POST")
	if done.Code != 201 || call("POST").Code != 400 {
		t.Fatal(done.Body)
	}
	var payload row
	check(t, json.Unmarshal(done.Body.Bytes(), &payload))
	user := payload["user"].(row)
	if user["handle"] != "gh12-2" || user["id"] == "a" || user["avatarUrl"] != "https://avatars.githubusercontent.com/u/12?s=96" {
		t.Fatal(user)
	}
	id := user["id"].(string)
	f.request(t, id, "DELETE", githubPath+"/link", nil, 409)
	githubRedirect(t, githubDo(f, githubBegin(t, f, "12", "a", "", nil)), "/?github=identity_in_use")
	githubRedirect(t, githubDo(f, githubBegin(t, f, "13", "a", "", nil)), "/?github=linked")
	githubRedirect(t, githubDo(f, githubBegin(t, f, "14", "a", "", nil)), "/?github=already_linked")
	status := f.request(t, "a", "GET", githubPath+"/status", nil, 200)
	if status["identity"].(row)["id"] != "13" || status["canUnlink"] != true {
		t.Fatal(status)
	}
	if out := f.request(t, "a", "DELETE", githubPath+"/link", nil, 200); out["identity"] != nil {
		t.Fatal(out)
	}
	f.exec(t, "UPDATE users SET display_name='本地资料' WHERE id=?", id)
	success := githubDo(f, githubBegin(t, f, "12", "", "?share_join=abcdefgh", nil))
	githubRedirect(t, success, join)
	local, _ := f.Store.ResolveSessionByRawToken(success.Result().Cookies()[0].Value)
	if local == nil || local.ID != id || local.DisplayName != "本地资料" {
		t.Fatal(local)
	}
	f.exec(t, "UPDATE users SET disabled=1 WHERE id=?", id)
	githubRedirect(t, githubDo(f, githubBegin(t, f, "12", "", "?share_join=abcdefgh", nil)), join+"&github=account_disabled")
}

func TestGitHubLogoutDuringExchange(t *testing.T) {
	t.Parallel()
	arrived, release := make(chan struct{}), make(chan struct{})
	f := newFixture(t, githubStub(t, func() { close(arrived); <-release }))
	token := httpx.RandomSecret()
	f.exec(t, "INSERT INTO sessions(hash,user_id,expires) VALUES(?,'a',?)", httpx.SHA256Hex(token), time.Now().Add(time.Hour).UnixMilli())
	r := githubBegin(t, f, "23", "", "", &http.Cookie{Name: "notes_session", Value: token})
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() { done <- githubDo(f, r) }()
	select {
	case <-arrived:
		f.exec(t, "DELETE FROM sessions WHERE user_id='a'")
	case <-time.After(3 * time.Second):
		close(release)
		t.Fatal("token exchange did not reach provider")
	}
	close(release)
	githubRedirect(t, <-done, "/?github=session_changed")
	if status := f.request(t, "a", "GET", githubPath+"/status", nil, 200); status["identity"] != nil {
		t.Fatal(status)
	}
}

func TestGitHubConcurrentFirstAdmin(t *testing.T) {
	t.Parallel()
	f := newFixture(t, githubStub(t, nil), func(d *Deps) { d.IsRegistrationOpen = func() bool { return false } })
	f.exec(t, "DELETE FROM users")
	results := make(chan *httptest.ResponseRecorder, 2)
	for range 2 {
		r := githubBegin(t, f, "21", "", "?oauth_request=auth_ABC1", nil)
		go func() { results <- githubDo(f, r) }()
	}
	var first string
	for range 2 {
		w := <-results
		githubRedirect(t, w, "/?oauth_request=auth_ABC1")
		user, _ := f.Store.ResolveSessionByRawToken(w.Result().Cookies()[0].Value)
		if user == nil || user.SiteRole != "admin" || first != "" && user.ID != first {
			t.Fatal("duplicate first registration")
		}
		first = user.ID
	}
	githubRedirect(t, githubDo(f, githubBegin(t, f, "22", "", "", nil)), "/?github=registration_closed")
}

func TestGitHubGuards(t *testing.T) {
	t.Parallel()
	now := time.Now()
	f := newFixture(t, githubStub(t, nil), func(d *Deps) { d.Now = func() time.Time { return now } })
	for name, v := range map[string]string{"Origin": "https://other.test", "Referer": "https://other.test/page", "Sec-Fetch-Site": "cross-site"} {
		req := httptest.NewRequest("GET", githubPath, nil)
		req.Header.Set(name, v)
		if githubDo(f, req).Code != 403 {
			t.Fatal(name)
		}
	}
	stale := githubBegin(t, f, "1", "", "", nil)
	now = now.Add(10 * time.Minute)
	githubRedirect(t, githubDo(f, stale), "/?github=invalid_request")
	cancel := githubBegin(t, f, "1", "", "", nil)
	cancel.URL.RawQuery += "&error=access_denied"
	githubRedirect(t, githubDo(f, cancel), "/?github=cancelled")
	githubRedirect(t, githubDo(f, githubBegin(t, f, "redirect", "", "", nil)), "/?github=unavailable")
}

func TestGitHubConfig(t *testing.T) {
	for _, key := range []string{"GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET", "PUBLIC_URL"} {
		t.Setenv(key, "")
	}
	if c, err := GitHubConfigFromEnvironment(); c != nil || err != nil {
		t.Fatal("expected disabled")
	}
	t.Setenv("GITHUB_CLIENT_SECRET", "private-test-value")
	if _, err := GitHubConfigFromEnvironment(); err == nil || strings.Contains(err.Error(), "private-test-value") {
		t.Fatal("bad configuration")
	}
	t.Setenv("GITHUB_CLIENT_ID", "notes")
	for _, v := range []string{"", "ftp://example.org", "https://user@example.org", "https://example.org/path", "https://example.org/?a=1", "https://example.org/#a"} {
		t.Setenv("PUBLIC_URL", v)
		if _, err := GitHubConfigFromEnvironment(); err == nil {
			t.Fatal(v)
		}
	}
	t.Setenv("PUBLIC_URL", "https://EXAMPLE.org:443/")
	c, err := GitHubConfigFromEnvironment()
	check(t, err)
	if c.PublicURL != "https://example.org" {
		t.Fatal(c.PublicURL)
	}
	f := newFixture(t)
	if out := f.request(t, "", "GET", githubPath, nil, 503); out["code"] != "disabled" {
		t.Fatal(out)
	}
	out := f.request(t, "a", "DELETE", githubPath+"/link", nil, 200)
	if out["enabled"] != false || out["identity"] != nil {
		t.Fatal(out)
	}
}
