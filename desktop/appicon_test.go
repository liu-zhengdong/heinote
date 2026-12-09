package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestParseAndSelectTrayICO(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("assets", "tray.ico"))
	if err != nil {
		t.Fatalf("read assets/tray.ico: %v", err)
	}
	entries, err := parseICOEntries(raw)
	if err != nil {
		t.Fatalf("parseICOEntries: %v", err)
	}
	if len(entries) < 5 {
		t.Fatalf("expected multi-resolution tray.ico, got %d entries", len(entries))
	}

	big, ok := selectICOEntry(entries, 128)
	if !ok || big.Width != 128 || big.Height != 128 {
		t.Fatalf("expected 128x128 entry, got %+v (ok=%v)", big, ok)
	}
	small, ok := selectICOEntry(entries, 32)
	if !ok || small.Width != 32 || small.Height != 32 {
		t.Fatalf("expected 32x32 entry, got %+v (ok=%v)", small, ok)
	}
	mid, ok := selectICOEntry(entries, 40)
	if !ok || mid.Width != 48 {
		t.Fatalf("expected 48px entry for 40px request, got %+v (ok=%v)", mid, ok)
	}
	huge, ok := selectICOEntry(entries, 512)
	if !ok || huge.Width != 256 {
		t.Fatalf("expected largest 256px fallback for 512px request, got %+v (ok=%v)", huge, ok)
	}
}

func TestParseICOEntriesRejectsInvalidData(t *testing.T) {
	for name, data := range map[string][]byte{
		"empty":     nil,
		"short":     {0, 0, 1, 0},
		"bad_type":  {0, 0, 2, 0, 1, 0},
		"truncated": {0, 0, 1, 0, 1, 0, 16, 16, 0, 0, 1, 0, 32, 0},
		"oob_entry": {
			0, 0, 1, 0, 1, 0,
			32, 32, 0, 0, 1, 0, 32, 0,
			0xFF, 0x00, 0x00, 0x00, // size = 255
			22, 0, 0, 0, // offset = 22 (past EOF)
		},
	} {
		if _, err := parseICOEntries(data); err == nil {
			t.Errorf("%s: expected error, got nil", name)
		}
	}
}

func TestCommandLineMatchesProfileDir(t *testing.T) {
	profile := `C:\Users\Alice Smith\AppData\Local\HeiNote\browser-profile`

	cases := []struct {
		name    string
		cmdLine string
		want    bool
	}{
		{
			name:    "exact quoted user-data-dir",
			cmdLine: `"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" --app=http://10.41.4.13:3000/ --user-data-dir="C:\Users\Alice Smith\AppData\Local\HeiNote\browser-profile" --no-first-run`,
			want:    true,
		},
		{
			name:    "case insensitive with trailing slash",
			cmdLine: `"msedge.exe" "--user-data-dir=c:/users/alice smith/appdata/local/heinote/browser-profile/" --app=http://127.0.0.1:3000`,
			want:    true,
		},
		{
			name:    "separate flag argument",
			cmdLine: `chrome.exe --user-data-dir "C:\Users\Alice Smith\AppData\Local\HeiNote\browser-profile" --app=http://127.0.0.1:3000`,
			want:    true,
		},
		{
			name:    "chromium renderer child process ignored",
			cmdLine: `"msedge.exe" --type=renderer --user-data-dir="C:\Users\Alice Smith\AppData\Local\HeiNote\browser-profile"`,
			want:    false,
		},
		{
			name:    "chromium utility child process ignored",
			cmdLine: `"msedge.exe" --type=utility --user-data-dir="C:\Users\Alice Smith\AppData\Local\HeiNote\browser-profile"`,
			want:    false,
		},
		{
			name:    "normal edge window ignored",
			cmdLine: `"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" --no-startup-window`,
			want:    false,
		},
		{
			name:    "similar prefix profile dir ignored",
			cmdLine: `"msedge.exe" --user-data-dir="C:\Users\Alice Smith\AppData\Local\HeiNote\browser-profile-2"`,
			want:    false,
		},
	}

	for _, tc := range cases {
		if got := commandLineMatchesProfileDir(tc.cmdLine, profile); got != tc.want {
			t.Errorf("%s: got %v, want %v (cmd=%q)", tc.name, got, tc.want, tc.cmdLine)
		}
	}
}
