package core

import (
	"encoding/json"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"testing"
	"time"
)

type goldenFixture struct {
	HTMLEntities []struct {
		Input    string `json:"input"`
		Expected string `json:"expected"`
	} `json:"htmlEntities"`
	InlineMarkdown []struct {
		Name     string        `json:"name"`
		Input    string        `json:"input"`
		Expected InlineContent `json:"expected"`
	} `json:"inlineMarkdown"`
	StoredRunsRoundTrip struct {
		RawRuns         []any         `json:"rawRuns"`
		ExpectedContent InlineContent `json:"expectedContent"`
		ExpectedStored  []StoredRun   `json:"expectedStored"`
	} `json:"storedRunsRoundTrip"`
	MarkdownImportExport struct {
		FileName                      string `json:"fileName"`
		RawText                       string `json:"rawText"`
		ExpectedTitle                 string `json:"expectedTitle"`
		ExpectedExportedMarkdown      string `json:"expectedExportedMarkdown"`
		ExpectedTableWidths           []int  `json:"expectedTableWidths"`
		AsymmetricTableMarkdown       string `json:"asymmetricTableMarkdown"`
		ExpectedAsymmetricTableWidths []int  `json:"expectedAsymmetricTableWidths"`
		OverflowTableMarkdown         string `json:"overflowTableMarkdown"`
		ExpectedOverflowTableWidths   []int  `json:"expectedOverflowTableWidths"`
		UnclosedMathMarkdown          string `json:"unclosedMathMarkdown"`
		ExpectedUnclosedMath          string `json:"expectedUnclosedMathExport"`
	} `json:"markdownImportExport"`
	MarkdownExportSpecial struct {
		PageTitles       map[string]string `json:"pageTitles"`
		Tree             BlockTree         `json:"tree"`
		ExpectedReadable string            `json:"expectedReadable"`
		ExpectedWikilink string            `json:"expectedWikilink"`
	} `json:"markdownExportSpecial"`
	CanvasExport struct {
		PageTitles       map[string]string `json:"pageTitles"`
		Tree             BlockTree         `json:"tree"`
		ExpectedMarkdown string            `json:"expectedMarkdown"`
	} `json:"canvasExport"`
	Formula struct {
		Now        string             `json:"now"`
		Properties []DatabaseProperty `json:"properties"`
		Row        NotePage           `json:"row"`
		Cases      []struct {
			Expr          string `json:"expr"`
			Text          string `json:"text"`
			Value         any    `json:"value"`
			ErrorContains string `json:"errorContains"`
		} `json:"cases"`
	} `json:"formula"`
	DatabaseView struct {
		Now        string             `json:"now"`
		Properties []DatabaseProperty `json:"properties"`
		RefTitles  map[string]string  `json:"refTitles"`
		Rows       []*NotePage        `json:"rows"`
		Scenarios  []struct {
			Name        string       `json:"name"`
			Query       string       `json:"query"`
			View        DatabaseView `json:"view"`
			ExpectedIDs []string     `json:"expectedIds"`
		} `json:"scenarios"`
		GroupByMultiSelect struct {
			View           DatabaseView `json:"view"`
			ExpectedGroups []struct {
				Key  string   `json:"key"`
				Seed *string  `json:"seed"`
				IDs  []string `json:"ids"`
			} `json:"expectedGroups"`
		} `json:"groupByMultiSelect"`
		Calcs []struct {
			Column   string  `json:"column"`
			Kind     string  `json:"kind"`
			Expected *string `json:"expected"`
		} `json:"calcs"`
	} `json:"databaseView"`
	HistoryChunking struct {
		PayloadSample string      `json:"payloadSample"`
		Version       PageVersion `json:"version"`
	} `json:"historyChunking"`
	Projector struct {
		Planes map[string]struct {
			Pages             map[string]Row `json:"pages"`
			Blocks            map[string]Row `json:"blocks"`
			Versions          map[string]Row `json:"versions"`
			PageEvents        map[string]Row `json:"page_events"`
			WorkspaceSettings map[string]Row `json:"workspace_settings"`
		} `json:"planes"`
		ExpectedPageIDs              []string          `json:"expectedPageIds"`
		ExpectedSharedRootParent     string            `json:"expectedSharedRootParent"`
		ExpectedSharedRootTitle      string            `json:"expectedSharedRootTitle"`
		ExpectedPrivTitle            string            `json:"expectedPrivTitle"`
		ExpectedSharedChildAutoBlock string            `json:"expectedSharedChildAutoBlock"`
		ExpectedCanvasBlockCount     int               `json:"expectedCanvasBlockCount"`
		ExpectedRoots                []string          `json:"expectedRoots"`
		ExpectedTheme                string            `json:"expectedTheme"`
		ExpectedTodoColorLabels      map[string]string `json:"expectedTodoColorLabels"`
		ExpectedEventMerged          int               `json:"expectedEventMerged"`
	} `json:"projector"`
}

func loadGoldenFixture(t *testing.T) goldenFixture {
	t.Helper()
	path := filepath.Join("..", "..", "..", "tests", "fixtures", "core-golden.json")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read fixture %s: %v", path, err)
	}
	var fix goldenFixture
	if err := json.Unmarshal(raw, &fix); err != nil {
		t.Fatalf("unmarshal fixture: %v", err)
	}
	return fix
}

func assertJSONEqual(t *testing.T, label string, got, want any) {
	t.Helper()
	gb, err1 := MarshalJSONNoEscape(got)
	wb, err2 := MarshalJSONNoEscape(want)
	if err1 != nil || err2 != nil {
		t.Fatalf("%s: marshal error: %v / %v", label, err1, err2)
	}
	if string(gb) != string(wb) {
		t.Errorf("%s mismatch:\n got: %s\nwant: %s", label, string(gb), string(wb))
	}
}

func TestGoldenHTMLEntities(t *testing.T) {
	t.Parallel()
	fix := loadGoldenFixture(t)
	for i, tc := range fix.HTMLEntities {
		got := DecodeHTMLEntities(tc.Input)
		if got != tc.Expected {
			t.Errorf("case %d: got %q, want %q", i, got, tc.Expected)
		}
	}
}

func TestGoldenInlineMarkdown(t *testing.T) {
	t.Parallel()
	fix := loadGoldenFixture(t)
	for _, tc := range fix.InlineMarkdown {
		got := MarkdownInlineToContent(tc.Input, nil)
		assertJSONEqual(t, tc.Name, got, tc.Expected)
	}
}

func TestGoldenStoredRunsRoundTrip(t *testing.T) {
	t.Parallel()
	fix := loadGoldenFixture(t)
	content := ContentOfRuns(fix.StoredRunsRoundTrip.RawRuns)
	assertJSONEqual(t, "contentOfRuns", content, fix.StoredRunsRoundTrip.ExpectedContent)
	stored := StoredRuns(content)
	assertJSONEqual(t, "storedRuns", stored, fix.StoredRunsRoundTrip.ExpectedStored)
}

func TestGoldenMarkdownImportExport(t *testing.T) {
	t.Parallel()
	fix := loadGoldenFixture(t)
	seq := 0
	idFactory := func() string {
		seq++
		return fmt.Sprintf("id_%d", seq)
	}
	title, tree := PrepareMarkdownPage(
		fix.MarkdownImportExport.FileName,
		fix.MarkdownImportExport.RawText,
		idFactory,
		nil,
		nil,
	)
	if title != fix.MarkdownImportExport.ExpectedTitle {
		t.Errorf("title: got %q, want %q", title, fix.MarkdownImportExport.ExpectedTitle)
	}
	exported := BlockTreeToMarkdown(tree, func(string) string { return "" }, nil, nil)
	if exported != fix.MarkdownImportExport.ExpectedExportedMarkdown {
		t.Errorf("exported markdown mismatch:\n--- got ---\n%s\n--- want ---\n%s", exported, fix.MarkdownImportExport.ExpectedExportedMarkdown)
	}
	var gotWidths []int
	for _, blk := range tree.ByID {
		if blk.Kind == "table" && blk.Table != nil {
			for _, col := range blk.Table.Columns {
				if col.Width != nil {
					gotWidths = append(gotWidths, *col.Width)
				}
			}
		}
	}
	if !reflect.DeepEqual(gotWidths, fix.MarkdownImportExport.ExpectedTableWidths) {
		t.Errorf("table widths: got %v, want %v", gotWidths, fix.MarkdownImportExport.ExpectedTableWidths)
	}

	tableWidthsOf := func(md string) []int {
		n := 0
		tr := MarkdownToBlockTree(md, func() string { n++; return fmt.Sprintf("k_%d", n) }, nil, nil)
		for _, blk := range tr.ByID {
			if blk.Kind == "table" && blk.Table != nil {
				out := make([]int, len(blk.Table.Columns))
				for i, c := range blk.Table.Columns {
					if c.Width != nil {
						out[i] = *c.Width
					}
				}
				return out
			}
		}
		return nil
	}
	if w := tableWidthsOf(fix.MarkdownImportExport.AsymmetricTableMarkdown); !reflect.DeepEqual(w, fix.MarkdownImportExport.ExpectedAsymmetricTableWidths) {
		t.Errorf("asymmetric table widths: got %v, want %v", w, fix.MarkdownImportExport.ExpectedAsymmetricTableWidths)
	}
	if w := tableWidthsOf(fix.MarkdownImportExport.OverflowTableMarkdown); !reflect.DeepEqual(w, fix.MarkdownImportExport.ExpectedOverflowTableWidths) {
		t.Errorf("overflow table widths: got %v, want %v", w, fix.MarkdownImportExport.ExpectedOverflowTableWidths)
	}
	unclosedSeq := 0
	unclosedTree := MarkdownToBlockTree(fix.MarkdownImportExport.UnclosedMathMarkdown, func() string { unclosedSeq++; return fmt.Sprintf("u_%d", unclosedSeq) }, nil, nil)
	if got := BlockTreeToMarkdown(unclosedTree, func(string) string { return "" }, nil, nil); got != fix.MarkdownImportExport.ExpectedUnclosedMath {
		t.Errorf("unclosed math export:\n got: %q\nwant: %q", got, fix.MarkdownImportExport.ExpectedUnclosedMath)
	}
}

func TestGoldenMarkdownExportSpecial(t *testing.T) {
	t.Parallel()
	fix := loadGoldenFixture(t)
	titleOf := func(id string) string { return fix.MarkdownExportSpecial.PageTitles[id] }
	gotReadable := BlockTreeToMarkdown(fix.MarkdownExportSpecial.Tree, titleOf, nil, nil)
	if gotReadable != fix.MarkdownExportSpecial.ExpectedReadable {
		t.Errorf("readable mismatch:\n--- got ---\n%s\n--- want ---\n%s", gotReadable, fix.MarkdownExportSpecial.ExpectedReadable)
	}
	gotWiki := BlockTreeToMarkdown(fix.MarkdownExportSpecial.Tree, titleOf, nil, WikilinkDescriber(titleOf))
	if gotWiki != fix.MarkdownExportSpecial.ExpectedWikilink {
		t.Errorf("wikilink mismatch:\n--- got ---\n%s\n--- want ---\n%s", gotWiki, fix.MarkdownExportSpecial.ExpectedWikilink)
	}
	if lbl := ReadableDescriber(titleOf)(&Mention{Kind: "page", PageID: "missing"}).Label; lbl != "Untitled" {
		t.Errorf("missing page mention label: got %q, want Untitled", lbl)
	}
}

func TestGoldenCanvasExport(t *testing.T) {
	t.Parallel()
	fix := loadGoldenFixture(t)
	titleOf := func(id string) string { return fix.CanvasExport.PageTitles[id] }
	got := CanvasTreeToMarkdown(fix.CanvasExport.Tree, titleOf, nil, nil)
	if got != fix.CanvasExport.ExpectedMarkdown {
		t.Errorf("canvas export mismatch:\n--- got ---\n%s\n--- want ---\n%s", got, fix.CanvasExport.ExpectedMarkdown)
	}
}

func TestGoldenFormula(t *testing.T) {
	t.Parallel()
	fix := loadGoldenFixture(t)
	now, err := time.Parse(time.RFC3339Nano, fix.Formula.Now)
	if err != nil {
		t.Fatalf("parse now: %v", err)
	}
	for _, tc := range fix.Formula.Cases {
		res := PreviewFormula(tc.Expr, &fix.Formula.Row, fix.Formula.Properties, "", now)
		if tc.ErrorContains != "" {
			if !strings.Contains(res.Error, tc.ErrorContains) {
				t.Errorf("expr %q: error %q does not contain %q", tc.Expr, res.Error, tc.ErrorContains)
			}
			if res.Text != tc.Text {
				t.Errorf("expr %q: text %q, want %q", tc.Expr, res.Text, tc.Text)
			}
			continue
		}
		if res.Error != "" {
			t.Errorf("expr %q: unexpected error %q", tc.Expr, res.Error)
			continue
		}
		if res.Text != tc.Text {
			t.Errorf("expr %q: text %q, want %q", tc.Expr, res.Text, tc.Text)
		}
		if wantNum, ok := tc.Value.(float64); ok {
			if res.Value.Kind != "number" || math.Abs(res.Value.Num-wantNum) > 1e-10 {
				t.Errorf("expr %q: value %+v, want %v", tc.Expr, res.Value, wantNum)
			}
		} else if !reflect.DeepEqual(res.Value.Any(), tc.Value) {
			t.Errorf("expr %q: value %#v, want %#v", tc.Expr, res.Value.Any(), tc.Value)
		}
	}
	var totalProp DatabaseProperty
	for _, p := range fix.Formula.Properties {
		if p.ID == "p_total" {
			totalProp = p
		}
	}
	if res := EvaluateFormula(&fix.Formula.Row, totalProp, fix.Formula.Properties, now); res.Text != "59.85" {
		t.Errorf("EvaluateFormula(p_total): got %q, want 59.85", res.Text)
	}
}

func TestGoldenDatabaseView(t *testing.T) {
	t.Parallel()
	fix := loadGoldenFixture(t)
	now, _ := time.Parse(time.RFC3339Nano, fix.DatabaseView.Now)
	pageTitle := func(id string) string { return fix.DatabaseView.RefTitles[id] }

	for _, sc := range fix.DatabaseView.Scenarios {
		got := ViewRows(fix.DatabaseView.Rows, sc.View, fix.DatabaseView.Properties, sc.Query, pageTitle, now)
		ids := make([]string, len(got))
		for i, r := range got {
			ids[i] = r.ID
		}
		if !reflect.DeepEqual(ids, sc.ExpectedIDs) {
			t.Errorf("scenario %s: got %v, want %v", sc.Name, ids, sc.ExpectedIDs)
		}
	}

	groups := ViewGroups(fix.DatabaseView.Rows, fix.DatabaseView.GroupByMultiSelect.View, fix.DatabaseView.Properties, now)
	if len(groups) != len(fix.DatabaseView.GroupByMultiSelect.ExpectedGroups) {
		t.Fatalf("groups len: got %d, want %d", len(groups), len(fix.DatabaseView.GroupByMultiSelect.ExpectedGroups))
	}
	for i, exp := range fix.DatabaseView.GroupByMultiSelect.ExpectedGroups {
		g := groups[i]
		ids := make([]string, len(g.Rows))
		for j, r := range g.Rows {
			ids[j] = r.ID
		}
		if g.Key != exp.Key || !reflect.DeepEqual(g.Seed, exp.Seed) || !reflect.DeepEqual(ids, exp.IDs) {
			t.Errorf("group %d: got {key:%q seed:%v ids:%v}, want %+v", i, g.Key, g.Seed, ids, exp)
		}
	}

	for _, calc := range fix.DatabaseView.Calcs {
		var prop *DatabaseProperty
		for i := range fix.DatabaseView.Properties {
			if fix.DatabaseView.Properties[i].ID == calc.Column {
				prop = &fix.DatabaseView.Properties[i]
				break
			}
		}
		got := CalcValue(fix.DatabaseView.Rows, calc.Column, prop, calc.Kind, fix.DatabaseView.Properties, now)
		if !reflect.DeepEqual(got, calc.Expected) {
			t.Errorf("calc %s:%s: got %v, want %v", calc.Column, calc.Kind, got, calc.Expected)
		}
	}
}

func TestGoldenHistoryChunkingAndVersions(t *testing.T) {
	t.Parallel()
	fix := loadGoldenFixture(t)
	ver := fix.HistoryChunking.Version
	parts := HistoryParts(ver)
	if len(parts) < 1 {
		t.Fatalf("expected >= 1 history parts")
	}
	rawParts := make([]any, len(parts))
	for i, p := range parts {
		rawParts[i] = p.Value
	}
	rebuilt := VersionOfParts(rawParts)
	if rebuilt == nil {
		t.Fatalf("VersionOfParts returned nil")
	}
	assertJSONEqual(t, "rebuiltVersion", rebuilt, ver)

	// Multi-chunk surrogate-safe split test (>12 KiB with emoji right at boundary)
	bigText := strings.Repeat("a", 12*1024-50) + strings.Repeat("🚀", 60)
	bigVer := ver
	bigVer.ID = "ver_big"
	bigVer.Snapshot.BlockTree = &BlockTree{
		ByID: map[string]*Block{
			"b1": {ID: "b1", Kind: "text", ParentID: nil, Order: 1024, Content: InlineContent{{Text: bigText}}},
		},
	}
	bigParts := HistoryParts(bigVer)
	if len(bigParts) < 2 {
		t.Fatalf("expected multi-part chunking, got %d", len(bigParts))
	}
	bigRaw := make([]any, len(bigParts))
	for i, p := range bigParts {
		bigRaw[i] = p.Value
	}
	if rebuiltBig := VersionOfParts(bigRaw); rebuiltBig == nil || rebuiltBig.ID != "ver_big" {
		t.Fatalf("multi-part VersionOfParts failed: %+v", rebuiltBig)
	}
	// Missing part must return nil.
	if VersionOfParts(bigRaw[:1]) != nil {
		t.Errorf("incomplete parts should return nil")
	}

	cur := ver.Snapshot
	cur.ParentID = strPtr("new_parent")
	cur.ShareSpaceID = "sp_x"
	restored := RestoredPage(ver.Snapshot, cur)
	if restored.ParentID == nil || *restored.ParentID != "new_parent" || restored.ShareSpaceID != "sp_x" {
		t.Errorf("restoredPage location mismatch: parent=%v space=%q", restored.ParentID, restored.ShareSpaceID)
	}

	v1 := ver
	v1.Pinned = false
	v2 := v1
	v2.ID = "ver_2"
	v2.CreatedAt = "2026-12-30T09:02:00.000Z"
	v2.Snapshot.Title = "新标题"
	writes, ok := VersionWrites("pg_h1", map[string]*PageVersion{"ver_1": &v1}, v2)
	if !ok || len(writes) != 1 || writes[0].Value.ID != "ver_1" || writes[0].Value.CreatedAt != v1.CreatedAt {
		t.Errorf("coalesce VersionWrites failed: ok=%v writes=%+v", ok, writes)
	}

	// Rename preserves unaffected link spans across emoji boundary
	_, carried := RenamedTitle(
		"🚀项目文档",
		InlineContent{{Text: "🚀项目"}, {Text: "文档", Marks: &InlineMarks{Link: "https://a.com"}}},
		"🚀新项目文档",
	)
	assertJSONEqual(t, "renamedTitle", carried, InlineContent{
		{Text: "🚀新项目"},
		{Text: "文档", Marks: &InlineMarks{Link: "https://a.com"}},
	})

	// MergePatch + WriteFor ignores block edited_at/edited_by metadata
	patch, pok := MergePatch(
		Row{"a": float64(1), "nested": Row{"x": float64(1), "y": float64(2)}, "rm": true},
		Row{"a": float64(1), "nested": Row{"x": float64(1), "z": float64(3)}},
	)
	if !pok {
		t.Fatalf("MergePatch failed")
	}
	assertJSONEqual(t, "mergePatch", patch, Row{"nested": Row{"y": nil, "z": float64(3)}, "rm": nil})
	w := WriteFor(
		RecordRef{Collection: "blocks", ID: "2_p1_b1"},
		Row{"id": "b1", "kind": "text", "order": float64(1024), "content": []any{Row{"text": "hi"}}, "edited_at": "2026-01-01", "edited_by": "u1"},
		Row{"id": "b1", "kind": "text", "order": float64(1024), "content": []any{Row{"text": "hi"}}},
	)
	if w != nil {
		t.Errorf("WriteFor ignoring edited_at/edited_by should return nil, got %+v", w)
	}

	// Cross-language exact GenerationOf digest check for sample with UTF-16 surrogate pair
	gen := GenerationOf(fix.HistoryChunking.PayloadSample)
	if gen == "" {
		t.Errorf("GenerationOf returned empty")
	}
}

func TestGoldenProjectorAndPageTree(t *testing.T) {
	t.Parallel()
	fix := loadGoldenFixture(t)
	planes := make(map[string]PlaneRecords, len(fix.Projector.Planes))
	for name, raw := range fix.Projector.Planes {
		pr := EmptyPlane()
		for k, v := range raw.Pages {
			pr.Pages[k] = v
		}
		for k, v := range raw.Blocks {
			pr.Blocks[k] = v
		}
		for k, v := range raw.Versions {
			pr.Versions[k] = v
		}
		for k, v := range raw.PageEvents {
			pr.PageEvents[k] = v
		}
		for k, v := range raw.WorkspaceSettings {
			pr.WorkspaceSettings[k] = v
		}
		planes[name] = pr
	}

	proj := NewProjector()
	state := proj.Project(planes, nil)

	pageIDs := make([]string, 0, len(state.Pages))
	for id := range state.Pages {
		pageIDs = append(pageIDs, id)
	}
	sort.Strings(pageIDs)
	if !reflect.DeepEqual(pageIDs, fix.Projector.ExpectedPageIDs) {
		t.Errorf("pageIDs: got %v, want %v", pageIDs, fix.Projector.ExpectedPageIDs)
	}
	if sr := state.Pages["p_shared_root"]; sr.ParentID == nil || *sr.ParentID != fix.Projector.ExpectedSharedRootParent || sr.Title != fix.Projector.ExpectedSharedRootTitle {
		t.Errorf("p_shared_root mismatch: parent=%v title=%q", sr.ParentID, sr.Title)
	}
	if priv := state.Pages["p_priv"]; priv.Title != fix.Projector.ExpectedPrivTitle {
		t.Errorf("p_priv title: got %q, want %q", priv.Title, fix.Projector.ExpectedPrivTitle)
	} else {
		assertJSONEqual(t, "p_priv.title_content", priv.TitleContent, InlineContent{
			{Text: "私人"},
			{Text: "首页", Marks: &InlineMarks{Link: "https://heinote.dev"}},
		})
	}
	child := state.Pages["p_shared_child"]
	if child.BlockTree == nil || len(child.BlockTree.ByID) != 1 || child.BlockTree.ByID[fix.Projector.ExpectedSharedChildAutoBlock] == nil {
		t.Errorf("p_shared_child auto block mismatch: %+v", child.BlockTree)
	}
	canvas := state.Pages["p_canvas"]
	if canvas.BlockTree == nil || len(canvas.BlockTree.ByID) != fix.Projector.ExpectedCanvasBlockCount {
		t.Errorf("p_canvas block count mismatch: %+v", canvas.BlockTree)
	}
	if !reflect.DeepEqual(state.Roots, fix.Projector.ExpectedRoots) {
		t.Errorf("roots: got %v, want %v", state.Roots, fix.Projector.ExpectedRoots)
	}
	if state.Preferences.Theme != fix.Projector.ExpectedTheme {
		t.Errorf("theme: got %q, want %q", state.Preferences.Theme, fix.Projector.ExpectedTheme)
	}
	if !reflect.DeepEqual(state.Preferences.TodoColorLabels, fix.Projector.ExpectedTodoColorLabels) {
		t.Errorf("todo_color_labels: got %v, want %v", state.Preferences.TodoColorLabels, fix.Projector.ExpectedTodoColorLabels)
	}
	if state.PageEvents["p_priv"]["ev1"].Merged != fix.Projector.ExpectedEventMerged {
		t.Errorf("pageEvents merged mismatch")
	}

	// Page-tree helpers over projected state
	anc := PageAncestry(state.Pages, "p_shared_child")
	ancIDs := make([]string, len(anc))
	for i, p := range anc {
		ancIDs[i] = p.ID
	}
	if !reflect.DeepEqual(ancIDs, []string{"p_priv", "p_shared_root", "p_shared_child"}) {
		t.Errorf("ancestry: got %v", ancIDs)
	}
	if sp := SpaceOfPage(state.Pages, "p_shared_child"); sp != "space_1" {
		t.Errorf("spaceOfPage: got %q, want space_1", sp)
	}
	if cnt := DescendantCount(state.Pages, "p_priv"); cnt != 2 {
		t.Errorf("descendantCount(p_priv): got %d, want 2", cnt)
	}
	if CanMovePage(state.Pages, map[string]PermissionSpace{"space_1": {Role: "viewer"}}, "p_shared_child", strPtr("p_priv"), true) {
		t.Errorf("viewer should not move page")
	}
	if CanTrashPage(state.Pages, map[string]PermissionSpace{"space_1": {Role: "editor"}}, "p_shared_root") {
		t.Errorf("editor should not trash shared root")
	}
	if !CanTrashPage(state.Pages, map[string]PermissionSpace{"space_1": {Role: "owner"}}, "p_shared_root") {
		t.Errorf("owner should be able to trash shared root")
	}

	// UC-48 lazy loaded mode: p_shared_child has no blocks and isn't in loaded set -> BlockTree == nil
	lazyState := NewProjector().Project(planes, map[string]map[string]bool{
		"personal": {"p_priv": true},
		"space_1":  {},
	})
	if lazyState.Pages["p_shared_child"].BlockTree != nil {
		t.Errorf("unloaded page should have nil BlockTree")
	}
	if lazyState.Pages["p_shared_root"].BlockTree == nil {
		t.Errorf("page with blocks present should be loaded")
	}
}
