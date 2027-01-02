package federation

import (
	"bytes"
	"crypto/ed25519"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"image"
	"image/png"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/avatar"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
)

// Simulate a browser carrying the nonce between independent SQLite instances.
func peerHandoff(t *testing.T, issuer, target *fixture, input row) (*http.Cookie, string) {
	t.Helper()
	input["peerUrl"] = issuer.PublicURL + "/notes"
	body, err := json.Marshal(input)
	check(t, err)
	res := httptest.NewRecorder()
	target.Mux.ServeHTTP(res, httptest.NewRequest("POST", peerPath+"/start", bytes.NewReader(body)))
	if res.Code != 200 {
		t.Fatal(res.Code, res.Body.String())
	}
	cookies := res.Result().Cookies()
	if len(cookies) != 1 || cookies[0].Path != peerPath || !cookies[0].HttpOnly || cookies[0].SameSite != http.SameSiteLaxMode || cookies[0].MaxAge != 600 {
		t.Fatal("unexpected peer browser cookie")
	}
	var start row
	check(t, json.Unmarshal(res.Body.Bytes(), &start))
	redirect, err := url.Parse(start["redirectUrl"].(string))
	check(t, err)
	q := redirect.Query()
	if q.Get("peer_handoff") != "1" || q.Get("aud") != target.PublicURL || start["peerOrigin"] != issuer.PublicURL {
		t.Fatal("unexpected peer handoff")
	}
	signed := issuer.request(t, "a", "POST", peerPath+"/sign", row{"aud": q.Get("aud"), "nonce": q.Get("nonce"), "returnTo": q.Get("return_to")}, 200)
	assertion := signed["assertion"].(string)
	if signed["redirectUrl"] != target.PublicURL+"/?peer_callback=1#assertion="+assertion {
		t.Fatal("incorrect callback fragment")
	}
	return cookies[0], assertion
}

func peerReturn(f *fixture, cookie *http.Cookie, assertion string) *httptest.ResponseRecorder {
	r := httptest.NewRequest("POST", peerPath+"/complete", strings.NewReader(`{"assertion":"`+assertion+`"}`))
	if cookie != nil {
		r.AddCookie(cookie)
	}
	w := httptest.NewRecorder()
	f.Mux.ServeHTTP(w, r)
	return w
}

func TestPeerBrowserLogin(t *testing.T) {
	t.Parallel()
	issuer := newFixture(t, func(d *Deps) { d.PublicURL = "http://localhost:8090" })
	target := newFixture(t, func(d *Deps) {
		d.PublicURL = "https://notes.example"
		d.IsRegistrationOpen = func() bool { return false }
	})
	issuer.exec(t, `UPDATE users SET handle='alice',display_name='小黑 🐾' WHERE id='a'`)
	target.exec(t, `UPDATE users SET handle='alice' WHERE id='b';
    INSERT INTO shares(id,token,user_id,scope,page_id,created_at) VALUES('join','share_123','b','user:b','p','today')`)

	// A previously unknown key can only be provisioned by a valid invitation.
	cookie, sign := peerHandoff(t, issuer, target, row{})
	denied := peerReturn(target, cookie, sign)
	if denied.Code != 403 || !strings.Contains(denied.Body.String(), "registration_closed") {
		t.Fatal(denied.Code, denied.Body.String())
	}
	var pngData bytes.Buffer
	check(t, png.Encode(&pngData, image.NewNRGBA(image.Rect(0, 0, 2, 2))))
	_, err := issuer.Store.Avatars.Put(nil, "a", &avatar.PreparedAvatar{Bytes: pngData.Bytes(), Ext: "png", ContentType: "image/png"})
	check(t, err)
	cookie, sign = peerHandoff(t, issuer, target, row{"shareJoin": "share_123"})
	if got := peerReturn(target, nil, sign); got.Code != 403 {
		t.Fatal("expected browser-bound challenge")
	}
	channel := make(chan *httptest.ResponseRecorder, 2)
	for range 2 {
		go func() { channel <- peerReturn(target, cookie, sign) }()
	}
	accepted, rejected := <-channel, <-channel
	if accepted.Code != 200 {
		accepted, rejected = rejected, accepted
	}
	if accepted.Code != 200 || rejected.Code != 403 || !strings.Contains(rejected.Body.String(), "invalid_request") {
		t.Fatal(accepted.Code, rejected.Code, accepted.Body.String(), rejected.Body.String())
	}
	var result row
	check(t, json.Unmarshal(accepted.Body.Bytes(), &result))
	user := result["user"].(row)
	if result["created"] != true || result["redirectTo"] != "/s/share_123?join=1" || user["handle"] != "alice_2" || user["displayName"] != "小黑 🐾" || user["siteRole"] != "user" {
		t.Fatal(result)
	}
	if user["avatarUrl"] == nil || !strings.HasSuffix(user["avatarUrl"].(string), ".webp") {
		t.Fatal("missing normalized peer avatar")
	}
	check(t, issuer.Store.Avatars.Remove(nil, "a"))
	var logged, cleared bool
	for _, cookie := range accepted.Result().Cookies() {
		switch cookie.Name {
		case "notes_session":
			u, _ := target.Store.ResolveSessionByRawToken(cookie.Value)
			logged = u != nil && u.ID == user["id"]
		case peerCookie:
			cleared = cookie.MaxAge < 0
		}
	}
	if !logged || !cleared {
		t.Fatal("expected established session and cleared browser cookie")
	}
	issuer.exec(t, `UPDATE users SET display_name='新名字' WHERE id='a'`)
	cookie, sign = peerHandoff(t, issuer, target, row{"authRequest": "auth_123"})
	again := peerReturn(target, cookie, sign)
	check(t, json.Unmarshal(again.Body.Bytes(), &result))
	if again.Code != 200 || result["created"] != false || result["user"].(row)["id"] != user["id"] || result["user"].(row)["displayName"] != "新名字" || result["redirectTo"] != "/?auth_request=auth_123" {
		t.Fatal(result)
	}
	target.exec(t, "UPDATE users SET disabled=1 WHERE id=?", user["id"])
	cookie, sign = peerHandoff(t, issuer, target, row{})
	if got := peerReturn(target, cookie, sign); got.Code != 403 || !strings.Contains(got.Body.String(), "account_disabled") {
		t.Fatal(got.Code, got.Body.String())
	}
}

func TestPeerAssertion(t *testing.T) {
	t.Parallel()
	ts := time.Now().UnixMilli()
	f := newFixture(t, func(d *Deps) {
		d.PublicURL = "https://issuer.example"
		d.Now = func() time.Time { return time.UnixMilli(ts) }
	})
	const aud = "http://[::1]:8080"
	f.request(t, "", "GET", peerPath+"/identity", nil, 401)
	identity := f.request(t, "a", "GET", peerPath+"/identity", nil, 200)
	for _, test := range []row{
		{"peerUrl": "https://ISSUER.example:443/path"},
		{"peerUrl": "https://name:pass@other.example"},
		{"peerUrl": "file:///notes"},
		{"peerUrl": "https://other.example", "shareJoin": ""},
	} {
		f.request(t, "", "POST", peerPath+"/start", test, 400)
	}
	nonce := httpx.RandomSecret()
	in := row{"aud": aud, "nonce": nonce, "returnTo": "https://other.example"}
	f.request(t, "a", "POST", peerPath+"/sign", in, 400)
	in["returnTo"] = aud + "/"
	signed := f.request(t, "a", "POST", peerPath+"/sign", in, 200)["assertion"].(string)
	p, hash, err := VerifyPeerAssertion(signed, aud, ts)
	check(t, err)
	if hash != identity["publicKeyHash"] || p.Exp-p.Iat != 120000 || p.Nonce != nonce || p.Iss != f.PublicURL {
		t.Fatal("unexpected signed payload")
	}

	// Wire-level contract: SPKI public key, PKCS#8 private key, unpadded
	// base64url, and Ed25519 signature over the exact encoded payload.
	var pub, priv string
	check(t, f.Store.DB.QueryRow("SELECT public_key,private_key FROM user_identity_keys WHERE user_id='a'").Scan(&pub, &priv))
	decode := func(v string) []byte {
		t.Helper()
		b, err := base64.RawURLEncoding.DecodeString(v)
		check(t, err)
		return b
	}
	public, err := x509.ParsePKIXPublicKey(decode(pub))
	check(t, err)
	private, err := x509.ParsePKCS8PrivateKey(decode(priv))
	check(t, err)
	body, sig, _ := strings.Cut(signed, ".")
	if pub != p.Pub || !ed25519.Verify(public.(ed25519.PublicKey), []byte(body), decode(sig)) || !private.(ed25519.PrivateKey).Public().(ed25519.PublicKey).Equal(public) {
		t.Fatal("wire format mismatch")
	}
	for _, tc := range []struct {
		raw, aud string
		now      int64
		code     string
	}{
		{signed, aud, ts + 120000, "expired"},
		{signed, aud, ts - 30001, "invalid_assertion"},
		{signed, "https://other.example", ts, "audience_mismatch"},
		{body + "." + base64.RawURLEncoding.EncodeToString(make([]byte, ed25519.SignatureSize)), aud, ts, "invalid_signature"},
	} {
		_, _, err := VerifyPeerAssertion(tc.raw, tc.aud, tc.now)
		if e, ok := err.(*httpx.APIError); !ok || e.Code != tc.code {
			t.Fatalf("want %s, got %v", tc.code, err)
		}
	}
}
