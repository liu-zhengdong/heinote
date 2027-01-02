package ioops

import (
	"bytes"
	"image"
	"image/color"
	"image/png"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
	"golang.org/x/image/bmp"
	"golang.org/x/image/tiff"
)

func oneFixture(name string) string {
	return filepath.Join("..", "..", "..", "tests", "fixtures", "onenote", name)
}

func oneBuild(t *testing.T, src, mode string) *builder {
	t.Helper()
	j := &importJob{ID: "test", UserID: "alice", TargetScope: "user:alice", Path: filepath.Join(t.TempDir(), "upload"), Title: filepath.Base(src), Options: row{"mode": mode}}
	b := &builder{ctx: t.Context(), job: j, report: row{}}
	if err := b.oneNote(src); err != nil {
		t.Fatal(err)
	}
	if entries, err := os.ReadDir(filepath.Dir(j.Path)); err != nil || len(entries) != len(b.files) {
		t.Fatalf("unexpected staging entries: %v %v", entries, err)
	}
	return b
}

func TestOneNoteNotebook(t *testing.T) {
	t.Parallel()
	b := oneBuild(t, oneFixture("sample-notebook.onepkg"), "auto")
	t.Logf("WASM CAB pages=%d blobs=%d canvas=%v documents=%v", len(b.pages), len(b.files), b.report["canvasPages"], b.report["documentPages"])
	if len(b.pages) < 8 || len(b.files) < 3 || b.report["canvasPages"].(int) < 3 || b.report["documentPages"].(int) < 3 {
		t.Fatal("missing notebook contents")
	}
	var group string
	var nested, mathPage, checked, unchecked bool
	handwritten := 0
	for _, p := range b.pages {
		if p.Title == "New Section Group" {
			group = p.ID
		}
		if p.Title == "New Section 2" && group != "" && p.ParentID == group {
			nested = true
		}
		card, ink := false, false
		for _, blk := range p.Blocks {
			blk["page"] = p.ID
			if err := store.ValidateStrictFields("blocks", blk); err != nil {
				t.Fatalf("%s/%s: %v", p.Title, blk["kind"], err)
			}
			switch blk["kind"] {
			case "canvas_ink":
				ink = true
			case "canvas_card":
				card = true
			case "todo":
				checked = checked || blk["checked"] == true
				unchecked = unchecked || blk["checked"] == false
			}
			if p.Title == "Math" {
				text := core.InlinePlainText(core.ContentOfRuns(blk["content"]))
				if strings.Contains(text, "Cauchy") && p.Kind == "document" {
					mathPage = true
				}
				if strings.ContainsFunc(text, func(c rune) bool { return c >= 0xfdd0 && c <= 0xfdef || c == 0xfffd }) {
					t.Fatal("unclean math characters")
				}
			}
		}
		if p.Title == "Test Page" && p.Kind == "canvas" && card && ink {
			handwritten++
		}
	}
	if !nested || !mathPage || !checked || !unchecked || handwritten < 2 {
		t.Fatalf("nested=%v math=%v checked=%v unchecked=%v ink=%d", nested, mathPage, checked, unchecked, handwritten)
	}
}

func TestOneNoteZip(t *testing.T) {
	t.Parallel()
	files := map[string]string{}
	for name, fixture := range map[string]string{
		"Open Notebook.onetoc2": "Open Notebook.onetoc2",
		"Quick Notes.one":       "chinese-link/Quick Notes.one",
		"Cloud.one":             "non-legacy/New Section 2.one",
		"Broken.one":            "malformed/outline-self-cycle.one",
	} {
		data, err := os.ReadFile(oneFixture(fixture))
		if err != nil {
			t.Fatal(err)
		}
		files["中文笔记本/"+name] = string(data)
	}
	b, _ := readVault(t, "onenote", files)
	if b.report["rootPageId"] != "parent" || len(b.report["topLevelPageIds"].([]string)) != 2 {
		t.Fatalf("expected two valid sections under parent: %v", b.report)
	}
	if b.report["links"].(int) < 1 || b.report["skippedSections"] != 1 || !strings.Contains(strings.Join(b.report["warnings"].([]string), ""), "Broken") {
		t.Fatal(b.report)
	}
	for _, p := range b.pages {
		for _, blk := range p.Blocks {
			for _, r := range core.ContentOfRuns(blk["content"]) {
				if r.Mention != nil && r.Mention.Kind == "page" && r.Mention.PageID != "" {
					return
				}
			}
		}
	}
	t.Fatal("missing resolved page mention")
}

func TestOneNoteMalformed(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	b := builder{ctx: t.Context(), job: &importJob{ID: "test", Path: filepath.Join(dir, "upload")}, report: row{}}
	if err := b.oneNote(oneFixture("malformed/transaction-log-cycle.one")); err == nil {
		t.Fatal("corrupt section was imported")
	}
	if items, err := os.ReadDir(dir); err != nil || len(items)+len(b.pages)+len(b.files) != 0 {
		t.Fatal("failed import left data", items, err)
	}
}

func TestOneNoteModes(t *testing.T) {
	t.Parallel()
	doc := oneBuild(t, oneFixture("handwriting_recognition.one"), "document")
	if doc.report["documentPages"] != 2 || doc.report["canvasPages"] != 0 || !strings.Contains(strings.Join(doc.report["warnings"].([]string), ""), "手写墨迹") {
		t.Fatal(doc.report)
	}
	canvas := oneBuild(t, oneFixture("joplin/scaled_ink.one"), "canvas")
	if canvas.report["canvasPages"] != 1 {
		t.Fatal(canvas.report)
	}
	for _, blk := range canvas.pages[1].Blocks {
		if blk["kind"] == "canvas_ink" {
			ink := core.NormalizeCanvasInk(blk["ink"])
			if ink == nil || len(ink.Strokes) == 0 || ink.Strokes[0].Color != "#e71225" {
				t.Fatal("stroke color lost")
			}
			return
		}
	}
	t.Fatal("missing canvas ink")
}

func TestOneNoteRaster(t *testing.T) {
	t.Parallel()
	img := image.NewRGBA(image.Rect(0, 0, 3, 2))
	img.Set(0, 1, color.RGBA{255, 0, 0, 255})
	for _, mime := range []string{"image/bmp", "image/tiff"} {
		var input bytes.Buffer
		var err error
		if mime == "image/bmp" {
			err = bmp.Encode(&input, img)
		} else {
			err = tiff.Encode(&input, img, nil)
		}
		if err != nil {
			t.Fatal(err)
		}
		data, err := oneRasterPNG(bytes.NewReader(input.Bytes()), mime)
		if err != nil {
			t.Fatal(err)
		}
		result, err := png.Decode(bytes.NewReader(data))
		if err != nil {
			t.Fatal(err)
		}
		if result.Bounds() != img.Bounds() || color.RGBAModel.Convert(result.At(0, 1)) != img.RGBAAt(0, 1) {
			t.Fatal("invalid PNG")
		}
	}
}

func TestOneNoteInkLimits(t *testing.T) {
	t.Parallel()
	// Hit both count and payload boundaries, including rollback of the last
	// attempted stroke when a group grows beyond 64 KiB.
	for _, size := range []int{2, 540} {
		ink := oneInk{}
		for i := range 70 {
			st := oneStroke{Width: 100}
			for j := range size {
				st.Points = append(st.Points, [2]float64{float64(120 * j), float64(200*(j%2) + i)})
			}
			ink.Strokes = append(ink.Strokes, st)
		}
		var acc oneBlocks
		acc.pack(ink.world(0, 0))
		count := 0
		for _, b := range acc.blocks {
			count += len(b.Ink.Strokes)
			data, err := core.MarshalJSONNoEscape(b.Ink)
			if err != nil || len(data) > 64<<10 || len(b.Ink.Strokes) > 64 {
				t.Fatal("overfull ink block", len(data))
			}
			for _, st := range b.Ink.Strokes {
				if len(st.Points) > 500 || st.Width != 3.78 {
					t.Fatal("ink conversion changed")
				}
			}
		}
		if count != 70 || (size == 2 && len(acc.blocks) != 2) || (size == 540 && len(acc.blocks) <= 2) {
			t.Fatalf("points=%d strokes=%d blocks=%d", size, count, len(acc.blocks))
		}
	}
}
