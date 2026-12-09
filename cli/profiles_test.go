package main

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestProfilesTwoDimensionalIsolationAndURLMatch(t *testing.T) {
	cfgDir := t.TempDir()
	t.Setenv("HEINOTE_CONFIG_DIR", cfgDir)
	t.Setenv("HEINOTE_URL", "")
	t.Setenv("HEINOTE_TOKEN", "")
	t.Setenv("HEINOTE_INSTANCE", "")
	t.Setenv("HEINOTE_AGENT", "")

	// Save 2 instances x 2 agents without overwriting one another.
	instA, agent1, err := saveProfileCredential("local", "http://127.0.0.1:3000/", "claude", &AgentProfile{
		Name: "Claude", DisplayName: "Claude Code", Avatar: "preset:claude", Access: "write",
	}, "notes_local_claude", "")
	if err != nil || instA != "local" || agent1 != "claude" {
		t.Fatalf("save local/claude failed: inst=%q agent=%q err=%v", instA, agent1, err)
	}
	if _, _, err := saveProfileCredential("local", "http://127.0.0.1:3000", "codex", &AgentProfile{
		Name: "Codex", DisplayName: "Codex Runner", Avatar: "preset:gpt", Access: "write",
	}, "notes_local_codex", "whsec_codex"); err != nil {
		t.Fatalf("save local/codex failed: %v", err)
	}
	if _, _, err := saveProfileCredential("bob", "https://bob.example.com:443/p/abc", "claude", nil, "notes_bob_claude", ""); err != nil {
		t.Fatalf("save bob/claude failed: %v", err)
	}
	if _, _, err := saveProfileCredential("bob", "https://bob.example.com", "codex", nil, "notes_bob_codex", ""); err != nil {
		t.Fatalf("save bob/codex failed: %v", err)
	}

	pc, err := loadProfilesConfig()
	if err != nil {
		t.Fatalf("loadProfilesConfig failed: %v", err)
	}
	if pc.Instances["bob"].URL != "https://bob.example.com" {
		t.Fatalf("expected normalized origin for bob, got %q", pc.Instances["bob"].URL)
	}

	// Verify all 4 pairs resolve independently.
	cases := []struct {
		inst, agent, wantURL, wantTok string
	}{
		{"local", "claude", "http://127.0.0.1:3000", "notes_local_claude"},
		{"local", "codex", "http://127.0.0.1:3000", "notes_local_codex"},
		{"bob", "claude", "https://bob.example.com", "notes_bob_claude"},
		{"bob", "codex", "https://bob.example.com", "notes_bob_codex"},
	}
	for _, tc := range cases {
		res, err := resolveClientTarget(map[string]string{}, pc, "", "", tc.inst, tc.agent, nil)
		if err != nil {
			t.Fatalf("resolve (%s,%s) failed: %v", tc.inst, tc.agent, err)
		}
		if res.URL != tc.wantURL || res.Token != tc.wantTok {
			t.Fatalf("resolve (%s,%s) = (%q,%q), want (%q,%q)", tc.inst, tc.agent, res.URL, res.Token, tc.wantURL, tc.wantTok)
		}
	}

	// Verify URL auto-match picks up the matching instance and agent credential.
	matched, err := resolveClientTarget(map[string]string{}, pc, "https://bob.example.com/p/page_123", "", "", "codex", nil)
	if err != nil {
		t.Fatalf("url auto-match failed: %v", err)
	}
	if matched.InstanceName != "bob" || matched.Token != "notes_bob_codex" || matched.URL != "https://bob.example.com" {
		t.Fatalf("unexpected url auto-match: %+v", matched)
	}

	// Verify isolated cursor file paths differ across instance and agent dimensions.
	c1 := &Client{URL: "http://127.0.0.1:3000", InstanceName: "local", AgentName: "claude"}
	c2 := &Client{URL: "http://127.0.0.1:3000", InstanceName: "local", AgentName: "codex"}
	c3 := &Client{URL: "https://bob.example.com", InstanceName: "bob", AgentName: "claude"}
	p1, p2, p3 := defaultCursorFilePath(c1), defaultCursorFilePath(c2), defaultCursorFilePath(c3)
	if p1 == p2 || p1 == p3 || p2 == p3 {
		t.Fatalf("expected distinct cursor paths, got p1=%q p2=%q p3=%q", p1, p2, p3)
	}
}

func TestLegacyEnvCompatAndCrossInstanceLeakPrevention(t *testing.T) {
	cfgDir := t.TempDir()
	t.Setenv("HEINOTE_CONFIG_DIR", cfgDir)
	t.Setenv("HEINOTE_URL", "")
	t.Setenv("HEINOTE_TOKEN", "")
	t.Setenv("HEINOTE_INSTANCE", "")
	t.Setenv("HEINOTE_AGENT", "")

	legacy := map[string]string{
		"HEINOTE_URL":   "https://legacy.example.com",
		"HEINOTE_TOKEN": "notes_legacy_secret",
	}
	pc := newEmptyProfilesConfig()
	pc.Instances["other"] = InstanceEntry{URL: "https://other.example.com"}

	// Legacy mode with no overrides still uses legacy URL + token.
	res, err := resolveClientTarget(legacy, pc, "", "", "", "", nil)
	if err != nil {
		t.Fatalf("legacy resolve failed: %v", err)
	}
	if res.URL != "https://legacy.example.com" || res.Token != "notes_legacy_secret" {
		t.Fatalf("expected legacy URL+token, got %+v", res)
	}

	// Selecting another instance without a credential must NOT leak the legacy token!
	otherRes, err := resolveClientTarget(legacy, pc, "", "", "other", "", nil)
	if err != nil {
		t.Fatalf("other instance resolve failed: %v", err)
	}
	if otherRes.Token != "" {
		t.Fatalf("SECURITY: leaked legacy token to another instance: %q", otherRes.Token)
	}

	// Selecting an explicit --agent must NOT silently fall back to legacy token.
	agentRes, err := resolveClientTarget(legacy, pc, "", "", "", "codex", nil)
	if err != nil {
		t.Fatalf("explicit agent resolve failed: %v", err)
	}
	if agentRes.Token != "" {
		t.Fatalf("expected empty token for explicit unconfigured agent, got %q", agentRes.Token)
	}
}

func TestEncodeAvatarDataURLValidation(t *testing.T) {
	dir := t.TempDir()
	validPNG := filepath.Join(dir, "avatar.png")
	// Minimal PNG header + payload.
	pngBytes := []byte{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d}
	if err := os.WriteFile(validPNG, pngBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	dataURL, err := encodeAvatarDataURL(validPNG)
	if err != nil || !strings.HasPrefix(dataURL, "data:image/png;base64,") {
		t.Fatalf("expected valid PNG data URL, got err=%v url=%q", err, dataURL)
	}

	invalidFile := filepath.Join(dir, "fake.png")
	if err := os.WriteFile(invalidFile, []byte("not an image"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := encodeAvatarDataURL(invalidFile); err == nil {
		t.Fatalf("expected invalid image magic to fail")
	}

	hugeFile := filepath.Join(dir, "huge.png")
	huge := append([]byte{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a}, bytes.Repeat([]byte{'A'}, maxAuthAvatarBytes)...)
	if err := os.WriteFile(hugeFile, huge, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := encodeAvatarDataURL(hugeFile); err == nil {
		t.Fatalf("expected oversized avatar to fail")
	}
}
