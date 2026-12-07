package main

import (
	"testing"
)

func TestParseFlagsInterleaved(t *testing.T) {
	specs := []flagSpec{
		{name: "title"},
		{name: "link", multi: true},
		{name: "pin", isBool: true},
	}
	p, err := parseFlags([]string{"p1", "--title", "Hello", "p2", "--link=a", "--link", "b", "--pin", "--", "--not-a-flag"}, specs)
	if err != nil {
		t.Fatalf("unexpected err: %v", err)
	}
	if len(p.pos) != 3 || p.pos[0] != "p1" || p.pos[1] != "p2" || p.pos[2] != "--not-a-flag" {
		t.Fatalf("unexpected pos: %#v", p.pos)
	}
	if p.str("title") != "Hello" {
		t.Fatalf("expected title Hello, got %q", p.str("title"))
	}
	if !p.flag("pin") {
		t.Fatalf("expected pin=true")
	}
	links := p.list("link")
	if len(links) != 2 || links[0] != "a" || links[1] != "b" {
		t.Fatalf("unexpected links: %#v", links)
	}
}

func TestParseFlagsDashStdinValue(t *testing.T) {
	p, err := parseFlags([]string{"pg_1", "--text", "-"}, []flagSpec{{name: "text"}})
	if err != nil {
		t.Fatalf("unexpected err: %v", err)
	}
	if p.str("text") != "-" || len(p.pos) != 1 || p.pos[0] != "pg_1" {
		t.Fatalf("unexpected parse result: pos=%v text=%q", p.pos, p.str("text"))
	}
}

func TestIsNewerVersion(t *testing.T) {
	cases := []struct {
		cand string
		cur  string
		want bool
	}{
		{"0.1.80", "0.1.79", true},
		{"v0.2.0", "v0.1.99", true},
		{"1.0.0", "0.9.9", true},
		{"0.1.79", "0.1.79", false},
		{"0.1.78", "0.1.79", false},
		{"0.1.80", "0.1.80-rc.1", true},
		{"0.1.80-rc.1", "0.1.80", false},
		{"0.1.80", "dev", false},
		{"invalid", "0.1.79", false},
	}
	for _, tc := range cases {
		if got := isNewerVersion(tc.cand, tc.cur); got != tc.want {
			t.Errorf("isNewerVersion(%q, %q) = %v, want %v", tc.cand, tc.cur, got, tc.want)
		}
	}
}

func TestRewriteMarkdownLineSkipsCodeSpans(t *testing.T) {
	called := 0
	mockUpload := func(target string) map[string]any {
		called++
		return map[string]any{
			"path": "files/agent/x/" + target,
			"name": target,
			"type": "image/png",
		}
	}
	line := "Code `![skip](a.png)` and ``![[skip2.png]]`` plus ![real](pic.png) and ![[wiki.png|300]]"
	got := rewriteMarkdownLine(line, "personal", mockUpload)
	if called != 2 {
		t.Fatalf("expected 2 uploads, got %d (out=%q)", called, got)
	}
	want := "Code `![skip](a.png)` and ``![[skip2.png]]`` plus ![real](/api/v1/files/personal?path=files%2Fagent%2Fx%2Fpic.png) and ![wiki.png](/api/v1/files/personal?path=files%2Fagent%2Fx%2Fwiki.png)"
	if got != want {
		t.Fatalf("mismatch:\n got: %s\nwant: %s", got, want)
	}
}

func TestRegisteredCommandCount(t *testing.T) {
	if len(commands) < 70 {
		t.Fatalf("expected >=70 registered commands, got %d", len(commands))
	}
}
