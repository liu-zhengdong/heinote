package store

import (
	"errors"
	"regexp"
	"testing"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
)

func TestNewPageIDAndPrefixResolution(t *testing.T) {
	t.Parallel()
	shortRe := regexp.MustCompile(`^[0-9a-z]{8}$`)
	seen := make(map[string]bool, 500)
	for range 500 {
		id := httpx.NewPageID()
		if !shortRe.MatchString(id) {
			t.Fatalf("unexpected page id format: %q", id)
		}
		seen[id] = true
	}
	if len(seen) < 499 {
		t.Fatalf("unexpected duplicate rate: %d/500", len(seen))
	}

	st, err := Open(t.TempDir())
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()

	now := httpx.NowISO()
	_, _ = st.DB.Exec(`INSERT INTO users(id,handle,display_name,password_hash,site_role,created_at) VALUES('u1','alice','Alice','x','admin',?)`, now)
	_, _ = st.DB.Exec(`INSERT INTO users(id,handle,display_name,password_hash,site_role,created_at) VALUES('u2','bob','Bob','x','user',?)`, now)
	_, _ = st.DB.Exec(`INSERT INTO spaces(id,name,owner_id) VALUES('sp1','Shared','u1')`)
	_, _ = st.DB.Exec(`INSERT INTO members(space_id,user_id,role) VALUES('sp1','u1','owner')`)

	alice := Actor{User: User{ID: "u1", Handle: "alice", SiteRole: "admin"}}
	bob := Actor{User: User{ID: "u2", Handle: "bob", SiteRole: "user"}}

	putPage := func(scope, id string, extra Row) {
		row := Row{"id": id, "kind": "document", "created_at": now, "updated_at": now}
		for k, v := range extra {
			row[k] = v
		}
		if err := st.PutQ(st.DB, scope, "pages", id, row); err != nil {
			t.Fatalf("putPage %s/%s: %v", scope, id, err)
		}
	}

	legacyA := "217b669f-4b9b-4c3a-8eaf-13958a502815"
	sharedUUID := "55aa66bb-1111-4444-8888-000000000001"
	ambig1 := "deadbeef-1111-4444-8888-000000000001"
	ambig2 := "deadbeef-2222-4444-8888-000000000002"
	purgingSame := "cafebabe-1111-4444-8888-000000000001"
	liveSame := "cafebabe-2222-4444-8888-000000000002"
	bobPage := "99887766-1111-4444-8888-000000000001"

	putPage("user:u1", legacyA, nil)
	// Shared page present as both personal pointer and shared space body (same ID must not trigger ambiguity).
	putPage("user:u1", sharedUUID, Row{"share_space_id": "sp1"})
	putPage("sp1", sharedUUID, Row{"share_space_id": "sp1"})
	putPage("user:u1", ambig1, nil)
	putPage("user:u1", ambig2, nil)
	putPage("user:u1", purgingSame, Row{"purging": true})
	putPage("user:u1", liveSame, nil)
	putPage("user:u2", bobPage, nil)

	// NewUniquePageIDQ returns 8-char lowercase base36.
	if gen := st.NewUniquePageIDQ(st.DB, "user:u1"); !shortRe.MatchString(gen) {
		t.Fatalf("NewUniquePageIDQ returned %q", gen)
	}

	// Exact + 8-char lowercase/uppercase prefix match.
	for _, query := range []string{legacyA, "217b669f", "217B669F"} {
		got, scope, spaceID, err := st.ResolvePageID(alice, query)
		if err != nil || got != legacyA || scope != "personal" || spaceID != "personal" {
			t.Fatalf("ResolvePageID(%q) = (%q,%q,%q,%v)", query, got, scope, spaceID, err)
		}
	}

	// Prefix shorter than 8 chars or with invalid chars must not resolve.
	for _, bad := range []string{"217b669", "217b669%", "217b669/"} {
		got, _, _, err := st.ResolvePageID(alice, bad)
		if err != nil || got != "" {
			t.Fatalf("ResolvePageID(%q) expected miss, got (%q, %v)", bad, got, err)
		}
	}

	// Shared pointer + shared space body with identical ID resolves uniquely.
	if got, _, _, err := st.ResolvePageID(alice, "55aa66bb"); err != nil || got != sharedUUID {
		t.Fatalf("shared dedupe failed: (%q, %v)", got, err)
	}

	// Purging sibling with same prefix is ignored so live page matches uniquely.
	if got, _, _, err := st.ResolvePageID(alice, "cafebabe"); err != nil || got != liveSame {
		t.Fatalf("purging skip failed: (%q, %v)", got, err)
	}

	// Ambiguous prefix returns 409 ambiguous_page_id; longer prefix disambiguates.
	_, _, _, err = st.ResolvePageID(alice, "deadbeef")
	var httpErr *httpx.APIError
	if !errors.As(err, &httpErr) || httpErr.Status != 409 || httpErr.Code != "ambiguous_page_id" {
		t.Fatalf("expected 409 ambiguous_page_id, got %v", err)
	}
	if got, _, _, err := st.ResolvePageID(alice, "deadbeef-1"); err != nil || got != ambig1 {
		t.Fatalf("longer prefix failed: (%q, %v)", got, err)
	}

	// Cross-user isolation: Alice cannot match Bob's prefix, and vice versa.
	if got, _, _, err := st.ResolvePageID(alice, "99887766"); err != nil || got != "" {
		t.Fatalf("alice matched bob page: (%q, %v)", got, err)
	}
	if got, _, _, err := st.ResolvePageID(bob, "217b669f"); err != nil || got != "" {
		t.Fatalf("bob matched alice page: (%q, %v)", got, err)
	}
}
