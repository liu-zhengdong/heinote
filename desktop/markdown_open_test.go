package main

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestCollectMarkdownArgsAndPayload(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	assetsDir := filepath.Join(dir, "assets")
	if err := os.MkdirAll(assetsDir, 0o755); err != nil {
		t.Fatal(err)
	}
	imgBytes := []byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A}
	if err := os.WriteFile(filepath.Join(assetsDir, "demo.png"), imgBytes, 0o644); err != nil {
		t.Fatal(err)
	}
	// Parent-directory file must not be read (path traversal guard).
	parentSecret := filepath.Join(filepath.Dir(dir), "outside.png")
	_ = os.WriteFile(parentSecret, imgBytes, 0o644)
	defer os.Remove(parentSecret)

	mdPath := filepath.Join(dir, "设计方案.md")
	mdContent := "# 设计方案\n\n![示例](assets/demo.png)\n![逃逸](../outside.png)\n![外链](https://example.com/a.png)\n"
	if err := os.WriteFile(mdPath, []byte(mdContent), 0o644); err != nil {
		t.Fatal(err)
	}
	txtPath := filepath.Join(dir, "ignore.txt")
	if err := os.WriteFile(txtPath, []byte("hello"), 0o644); err != nil {
		t.Fatal(err)
	}

	gotArgs := collectMarkdownArgs([]string{mdPath, txtPath, mdPath, filepath.Join(dir, "missing.md")})
	if len(gotArgs) != 1 || gotArgs[0] != mdPath {
		t.Fatalf("unexpected collected markdown args: %v", gotArgs)
	}

	payload, err := collectLocalMarkdownPayload(mdPath)
	if err != nil {
		t.Fatalf("collectLocalMarkdownPayload failed: %v", err)
	}
	if payload.FileName != "设计方案.md" {
		t.Fatalf("unexpected fileName: %q", payload.FileName)
	}
	if len(payload.Attachments) != 1 {
		t.Fatalf("expected exactly 1 safe local attachment, got %d (%+v)", len(payload.Attachments), payload.Attachments)
	}
	if payload.Attachments[0].Ref != "assets/demo.png" || payload.Attachments[0].Type != "image/png" {
		t.Fatalf("unexpected attachment metadata: %+v", payload.Attachments[0])
	}
}

func TestSingleInstanceForwardsOpenFiles(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	gotCh := make(chan []string, 1)
	first, already, err := AcquireSingleInstanceWithFiles(dir, nil, func(files []string) {
		gotCh <- files
	})
	if err != nil || already {
		t.Fatalf("first AcquireSingleInstanceWithFiles failed: already=%v err=%v", already, err)
	}
	defer first.Close()

	want := []string{filepath.Join(dir, "a.md"), filepath.Join(dir, "b.markdown")}
	second, already2, err := AcquireSingleInstanceWithFiles(dir, want, nil)
	if err != nil || !already2 || second != nil {
		t.Fatalf("second AcquireSingleInstanceWithFiles unexpected: already=%v second=%v err=%v", already2, second, err)
	}

	select {
	case got := <-gotCh:
		if len(got) != len(want) || got[0] != want[0] || got[1] != want[1] {
			t.Fatalf("forwarded files mismatch: got=%v want=%v", got, want)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for forwarded open files")
	}
}
