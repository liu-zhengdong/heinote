package httpx

import "testing"

func TestPasswordHashAndMatches(t *testing.T) {
	t.Parallel()
	encoded, err := PasswordHash("super-secret-password-123")
	if err != nil {
		t.Fatalf("PasswordHash: %v", err)
	}
	if !PasswordMatches("super-secret-password-123", encoded) {
		t.Fatalf("expected matching password to pass")
	}
	if PasswordMatches("wrong-password", encoded) {
		t.Fatalf("expected wrong password to fail")
	}
	if PasswordMatches("anything", "") {
		t.Fatalf("expected empty encoded hash to fail")
	}
}
