package ioops

import (
	"archive/zip"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/core"
)

func readVault(t *testing.T, source string, entries map[string]string) (*builder, map[string]*pageBuild) {
	t.Helper()
	p := filepath.Join(t.TempDir(), "test.zip")
	out, err := os.Create(p)
	if err != nil {
		t.Fatal(err)
	}
	z := zip.NewWriter(out)
	for name, text := range entries {
		entry, err := z.CreateHeader(&zip.FileHeader{Name: name, Modified: time.Now().Add(-48 * time.Hour), Method: zip.Deflate})
		if err != nil {
			t.Fatal(err)
		}
		if _, err = entry.Write([]byte(text)); err != nil {
			t.Fatal(err)
		}
	}
	if err = z.Close(); err != nil {
		t.Fatal(err)
	}
	if err = out.Close(); err != nil {
		t.Fatal(err)
	}
	b := &builder{ctx: t.Context(), report: row{}, job: &importJob{ID: "import_a", UserID: "u1", Source: source, Path: p, ParentID: "parent", TargetScope: "space1"}}
	if err = b.parse(); err != nil {
		t.Fatal(err)
	}
	pages := map[string]*pageBuild{}
	for _, page := range b.pages {
		pages[page.Title] = page
	}
	return b, pages
}

func TestObsidianBasesAndEmbeds(t *testing.T) {
	t.Parallel()
	b, pages := readVault(t, "obsidian", map[string]string{
		"Vault/.obsidian/app.json": "{}",
		"Vault/队列/条2.md":           "---\r\ncreated: 2026-01-02\r\nstatus: Z\r\ncode: 001-2\r\n---\r\n[[../索引]] #需求\n![[../图.png]]\n![[../附.pdf]]",
		"Vault/队列/条10.md":          "---\ncreated: 2026-01-03\nstatus: A\ncode: 001-10\ntags: [需求]\n---\n![重复](../图.png)",
		"Vault/队列/排除.md":           "# 其它",
		"Vault/索引.md":              "[[队列/条2|任务]] [[未建|占位]]",
		"Vault/图.png":              "image", "Vault/附.pdf": "PDF",
		"Vault/bad.base": "bad: [invalid",
		"Vault/看板.base": `filters:
  and:
    - file.inFolder("队列")
    - file.ext == "md"
    - tags.contains("需求")
    - file.hasProperty("code")
formulas:
  天数: '(now() - file.mtime).days.round()'
properties:
  note.status:
    displayName: 状态
views:
  - type: cards
    name: 任务板
    groupBy:
      property: status
    groupOrder: [Z, A]
    order: [file.name, status, created, code]
    columnSize:
      status: 175
    filters:
      and:
        - status == "Z"
    sort:
      - property: created
        direction: DESC`,
	})
	db := pages["看板"]
	if db == nil || db.Kind != "database" || db.ParentID != "parent" || pages["条2"].ParentID != db.ID || pages["条10"].ParentID != db.ID || pages["排除"].ParentID != pages["队列"].ID {
		t.Fatalf("invalid hierarchy: %+v, %+v", pages, b.report)
	}
	if len(b.files) != 2 || b.report["links"] != 2 || !slices.Equal(b.report["unresolved"].([]string), []string{"未建"}) || !strings.Contains(b.report["warnings"].([]string)[0], "bad.base") {
		t.Fatalf("incorrect report: %+v", b.report)
	}
	blocks := pages["条2"].Blocks
	first := core.ContentOfRuns(blocks[1]["content"])[0]
	if blocks[0]["language"] != "yaml" || first.Mention == nil || first.Mention.PageID != pages["索引"].ID || blocks[len(blocks)-1]["kind"] != "file" {
		t.Fatal(blocks)
	}
	schema := db.Fields["database"].(row)
	cols := map[string]row{}
	for _, col := range schema["properties"].([]row) {
		cols[col["name"].(string)] = col
	}
	if cols["created"]["type"] != "date" || !slices.Equal(cols["code"]["options"].([]string), []string{"001-2", "001-10"}) || !slices.Equal(cols["状态"]["options"].([]string), []string{"Z", "A"}) {
		t.Fatal(cols)
	}
	values := pages["条2"].Fields["properties"].(map[string]string)
	if values[cols["天数"]["id"].(string)] != "2" {
		t.Fatal(values)
	}
	view := schema["views"].([]row)[0]
	status := cols["状态"]["id"].(string)
	if view["kind"] != "board" || view["group_by"] != status || view["filter"].(row)["property_id"] != status || view["widths"].(row)[status] != float64(175) || view["sorts"].([]row)[0]["direction"] != "desc" {
		t.Fatal(view)
	}
}

func TestNotionFolderAndRichBlocks(t *testing.T) {
	t.Parallel()
	b, pages := readVault(t, "notion", map[string]string{
		"Export/Home [123456789aaa].md": `# Home

<page url="https://app.notion.com/p/xxxxxxxxxxxxxxxxxxxxxdddddddddddd">
子页面
</page>
<mention url="https://app.notion.com/p/xxxxxxxxxxxxxxxxxxxxxdddddddddddd">子页面</mention> 在此。
[子页面](Home/子页面 [dddddddddddd].md)`,
		"Export/Home/子页面 [dddddddddddd].md": `- [ ] todo
- [x] done
<table header-row="true">
<tr><td>标题</td><td>时间</td></tr>
<tr><td>一</td><td>二</td></tr>
</table>
<callout icon="💡" color="blue_bg">
<b>提示</b>
</callout>
<toggle>展开
内容
</toggle>
<image source="file:///asset.png" />`,
		"Export/Home/asset.png": "image",
	})
	if len(b.pages) != 2 || len(b.files) != 1 || pages["子页面"].ParentID != pages["Home"].ID {
		t.Fatalf("%v %v", b.pages, b.report)
	}
	n := 0
	for _, block := range pages["Home"].Blocks {
		for _, run := range core.ContentOfRuns(block["content"]) {
			if run.Mention != nil && run.Mention.PageID == pages["子页面"].ID {
				n++
			}
		}
	}
	blocks := pages["子页面"].Blocks
	if n != 3 || len(blocks) != 7 || blocks[0]["checked"] != false || blocks[1]["checked"] != true || blocks[2]["kind"] != "table" || blocks[3]["color"] != "blue" || blocks[5]["parent_id"] != blocks[4]["id"] || blocks[6]["kind"] != "file" {
		t.Fatal(n, blocks)
	}
}
