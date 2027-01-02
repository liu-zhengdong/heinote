package federation

import (
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestQRLoginAndRevocation(t *testing.T) {
	t.Parallel()
	now := time.Now()
	f := newFixture(t, func(d *Deps) { d.QRTTL = 250 * time.Millisecond; d.Now = func() time.Time { return now } })
	const path = "/api/auth/qr/"
	newTicket := func() row { return f.request(t, "a", "POST", path+"create", nil, 201) }
	assertStatus := func(user string, ticket row, expected string) {
		t.Helper()
		if out := f.request(t, user, "GET", path+"status/"+ticket["ticketId"].(string), nil, 200); out["status"] != expected {
			t.Fatal(expected, out)
		}
	}
	redeem := func(ticket row, want int) row {
		t.Helper()
		return f.request(t, "", "POST", path+"redeem", row{"code": ticket["code"]}, want)
	}
	f.request(t, "", "POST", path+"create", nil, 401)
	for h, v := range map[string]string{"Authorization": "Bearer test", "Cookie": "notes_embed=test"} {
		req := httptest.NewRequest("POST", path+"create", nil)
		req.Header.Set("X-User", "a")
		req.Header.Set(h, v)
		if githubDo(f, req).Code != 403 {
			t.Fatal(h)
		}
	}
	one := newTicket()
	if one["expiresInMs"] != float64(250) {
		t.Fatal("TTL")
	}
	assertStatus("b", one, "expired")
	f.request(t, "b", "DELETE", path+one["ticketId"].(string), nil, 200)
	assertStatus("a", one, "pending")
	f.request(t, "a", "DELETE", path+one["ticketId"].(string), nil, 200)
	redeem(one, 401)
	two, three, four, five := newTicket(), newTicket(), newTicket(), newTicket()
	redeem(two, 401)
	f.RevokeUserTickets("a")
	for _, ticket := range []row{three, four, five} {
		assertStatus("a", ticket, "expired")
		redeem(ticket, 401)
	}
	stale := newTicket()
	now = now.Add(250 * time.Millisecond)
	assertStatus("a", stale, "expired")
	redeem(stale, 401)
	blocked := newTicket()
	f.exec(t, "UPDATE users SET disabled=1 WHERE id='a'")
	if out := redeem(blocked, 403); out["code"] != "account_disabled" {
		t.Fatal(out)
	}
	redeem(blocked, 401)
	for _, bad := range []row{{"code": "short"}, {"code": 12}, {"code": "0123456789abcdef", "user": "a"}} {
		if out := f.request(t, "", "POST", path+"redeem", bad, 401); out["code"] != "qr_login_invalid" {
			t.Fatal(out)
		}
	}
}

func TestQRSimultaneousRedeem(t *testing.T) {
	t.Parallel()
	now := time.Now()
	f := newFixture(t, func(d *Deps) { d.Now = func() time.Time { return now } })
	const path = "/api/auth/qr/"
	ticket := f.request(t, "a", "POST", path+"create", nil, 201)
	results := make(chan *httptest.ResponseRecorder, 8)
	for range cap(results) {
		go func() {
			req := httptest.NewRequest("POST", path+"redeem", strings.NewReader(`{"code":"`+ticket["code"].(string)+`"}`))
			results <- githubDo(f, req)
		}()
	}
	count := 0
	for range cap(results) {
		rec := <-results
		switch rec.Code {
		case 200:
			count++
			session, _ := f.Store.ResolveSessionByRawToken(rec.Result().Cookies()[0].Value)
			if session == nil || session.ID != "a" {
				t.Fatal("wrong session")
			}
		case 401:
			if len(rec.Result().Cookies()) != 0 {
				t.Fatal("replay got session")
			}
		default:
			t.Fatal(rec.Code)
		}
	}
	if count != 1 {
		t.Fatalf("successful redemptions: %d", count)
	}
	f.RevokeUserTickets("a")
	for _, want := range []string{"redeemed", "expired"} {
		status := f.request(t, "a", "GET", path+"status/"+ticket["ticketId"].(string), nil, 200)
		if status["status"] != want {
			t.Fatal(status)
		}
		now = now.Add(time.Minute)
	}
}
