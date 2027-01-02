package main

import (
	"path/filepath"
	"testing"
	"time"
)

func TestParseDeepLinkRoute(t *testing.T) {
	t.Parallel()
	valid := []struct {
		in   string
		want string
	}{
		{"heinote://open?page=Page_AbC123", "/?page=Page_AbC123"},
		{"heinote://open/?page=Page_AbC123&chat=Msg_9", "/?page=Page_AbC123&chat=Msg_9"},
		{"heinote:///?page=Page_AbC123", "/?page=Page_AbC123"},
		{"heinote://page/Page_AbC123", "/?page=Page_AbC123"},
		{"heinote://page/Page_AbC123/", "/?page=Page_AbC123"},
		{"heinote:///page/Page_AbC123?chat=Msg_9", "/?page=Page_AbC123&chat=Msg_9"},
		{"HEINOTE://PAGE/Page_AbC123", "/?page=Page_AbC123"},
		{"heinote://memos", "/?action=memo"},
		{"heinote://memo", "/?action=memo"},
		{"heinote://open?action=memo", "/?action=memo"},
		{"heinote://todos", "/?action=todo"},
		{"heinote://todo", "/?action=todo"},
		{"heinote://open?action=todo", "/?action=todo"},
		{"heinote://new", "/?action=new"},
		{"heinote://open?action=new", "/?action=new"},
		{"heinote://admin", "/admin"},
		{"heinote:///admin", "/admin"},
		{"heinote://", ""},
		{"heinote:///", ""},
		{"heinote://open", ""},
		{"heinote://open/", ""},
	}
	for _, tc := range valid {
		got, ok := ParseDeepLinkRoute(tc.in)
		if !ok || got != tc.want {
			t.Fatalf("ParseDeepLinkRoute(%q) = (%q, %v), want (%q, true)", tc.in, got, ok, tc.want)
		}
	}

	invalid := []string{
		"",
		"   ",
		"https://notes.example.com/?page=p1",
		"web+heinote://open?page=p1",
		"heinote://evil.com/steal",
		"heinote://open?page=",
		"heinote://open?page=bad/id",
		"heinote://open?page=bad\\id",
		"heinote://open?page=bad?id",
		"heinote://open?page=bad#id",
		"heinote://open?page=p1#",
		"heinote://open?chat=m1",
		"heinote://open?action=evil",
		"heinote://open?page=p1&action=memo",
		"heinote://page/",
		"heinote://page/p1/extra",
		"heinote://page/bad%2Fid",
		"heinote://page/bad%3Fid",
		"heinote://page/bad%23id",
		"heinote://memos?page=p1",
		"heinote://user@open?page=p1",
		"heinote://open:8080?page=p1",
		"heinote://open?page=p1\n",
		"heinote://open?page=p1\t",
	}
	for _, bad := range invalid {
		if got, ok := ParseDeepLinkRoute(bad); ok {
			t.Fatalf("ParseDeepLinkRoute(%q) unexpectedly succeeded with %q", bad, got)
		}
	}
}

func TestCollectDeepLinkArgs(t *testing.T) {
	t.Parallel()
	got := collectDeepLinkArgs([]string{
		"--autostart",
		"/tmp/note.md",
		"https://example.com/?page=p1",
		"heinote://evil.com/steal",
		"  heinote://open?page=Page_1  ",
		"heinote://open?page=Page_1",
		"heinote://memos",
	})
	if len(got) != 2 || got[0] != "heinote://open?page=Page_1" || got[1] != "heinote://memos" {
		t.Fatalf("unexpected collected deep link args: %#v", got)
	}
}

func TestAcquireSingleInstanceWithLaunchForwardsFilesAndURLs(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	type launchMsg struct {
		files []string
		urls  []string
	}
	gotCh := make(chan launchMsg, 1)

	first, already, err := AcquireSingleInstanceWithLaunch(dir, nil, nil, func(files []string, urls []string) {
		gotCh <- launchMsg{files: files, urls: urls}
	})
	if err != nil || already || first == nil {
		t.Fatalf("first AcquireSingleInstanceWithLaunch failed: already=%v err=%v", already, err)
	}
	defer first.Close()

	wantFiles := []string{filepath.Join(dir, "doc.md")}
	wantURLs := []string{"heinote://open?page=Page_1&chat=Msg_2"}
	second, already2, err := AcquireSingleInstanceWithLaunch(dir, wantFiles, wantURLs, nil)
	if err != nil || !already2 || second != nil {
		t.Fatalf("second AcquireSingleInstanceWithLaunch unexpected: already=%v second=%v err=%v", already2, second, err)
	}

	select {
	case msg := <-gotCh:
		if len(msg.files) != 1 || msg.files[0] != wantFiles[0] {
			t.Fatalf("files mismatch: got=%v want=%v", msg.files, wantFiles)
		}
		if len(msg.urls) != 1 || msg.urls[0] != wantURLs[0] {
			t.Fatalf("urls mismatch: got=%v want=%v", msg.urls, wantURLs)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for forwarded launch args")
	}
}

func TestBuildWindowsProtocolCommand(t *testing.T) {
	t.Parallel()
	got := buildWindowsProtocolCommand(`C:\Program Files\HeiNote\HeiNote.exe`)
	want := `"C:\Program Files\HeiNote\HeiNote.exe" "%1"`
	if got != want {
		t.Fatalf("got %q, want %q", got, want)
	}
}
