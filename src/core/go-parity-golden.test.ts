import { describe, expect, it } from "vitest";
import golden from "../../tests/fixtures/core-golden.json";
import { decodeHtmlEntities } from "./html-entities";
import { markdownInlineToContent } from "./inline-markdown";
import { contentOfRuns, storedRuns } from "./stored-runs";
import { prepareMarkdownPage } from "./markdown-import";
import { markdownToBlockTree } from "./markdown-blocks";
import { blockTreeToMarkdown, canvasTreeToMarkdown, readableDescriber, wikilinkDescriber } from "./export-markdown";
import { evaluateFormula, previewFormula } from "../features/database/formula";
import { calcValue, viewGroups, viewRows } from "../features/database/database-model";
import { historyParts, versionOfParts } from "../platform/history-record";
import { Projector, emptyPlane, mergePatch, writeFor, type PlaneRecords, type RecordValue } from "../platform/records";
import { pageAncestry, spaceOfPage, subtreeDescendantCounts, canMovePage, canTrashPage } from "./page-tree";
import { renamedTitle } from "./title";
import { restoredPage, versionWrites } from "./versions";
import type { BlockTree, DatabaseProperty, DatabaseView, NotePage, PageVersion } from "./types";

describe("core Go/TS cross-language golden parity", () => {
  it("decodes HTML entities identically", () => {
    for (const item of golden.htmlEntities) {
      expect(decodeHtmlEntities(item.input)).toBe(item.expected);
    }
  });

  it("parses inline Markdown, equations, links and autolinks identically", () => {
    for (const tc of golden.inlineMarkdown) {
      expect(markdownInlineToContent(tc.input), tc.name).toEqual(tc.expected);
    }
  });

  it("round-trips stored runs and normalizes mentions/marks identically", () => {
    const content = contentOfRuns(golden.storedRunsRoundTrip.rawRuns);
    expect(content).toEqual(golden.storedRunsRoundTrip.expectedContent);
    expect(storedRuns(content)).toEqual(golden.storedRunsRoundTrip.expectedStored);
  });

  it("imports Markdown to BlockTree and exports back identically", () => {
    let seq = 0;
    const idFactory = () => `id_${++seq}`;
    const { title, blockTree } = prepareMarkdownPage(
      golden.markdownImportExport.fileName,
      golden.markdownImportExport.rawText,
      idFactory,
    );
    expect(title).toBe(golden.markdownImportExport.expectedTitle);
    const exported = blockTreeToMarkdown(blockTree, () => "");
    expect(exported).toBe(golden.markdownImportExport.expectedExportedMarkdown);
    const tableBlock = Object.values(blockTree.by_id).find((b) => b.kind === "table");
    expect(tableBlock?.table?.columns.map((c) => c.width)).toEqual(golden.markdownImportExport.expectedTableWidths);

    // Asymmetric & overflow tables + unclosed block equation edge cases
    let seq2 = 0;
    const asymTree = markdownToBlockTree(golden.markdownImportExport.asymmetricTableMarkdown, () => `a_${++seq2}`);
    const asymWidths = Object.values(asymTree.by_id).find((b) => b.kind === "table")?.table?.columns.map((c) => c.width);
    expect(asymWidths).toEqual(golden.markdownImportExport.expectedAsymmetricTableWidths);

    let seq3 = 0;
    const overTree = markdownToBlockTree(golden.markdownImportExport.overflowTableMarkdown, () => `o_${++seq3}`);
    const overWidths = Object.values(overTree.by_id).find((b) => b.kind === "table")?.table?.columns.map((c) => c.width);
    expect(overWidths).toEqual(golden.markdownImportExport.expectedOverflowTableWidths);

    let seq4 = 0;
    const unclosed = markdownToBlockTree(golden.markdownImportExport.unclosedMathMarkdown, () => `u_${++seq4}`);
    expect(blockTreeToMarkdown(unclosed, () => "")).toBe(golden.markdownImportExport.expectedUnclosedMathExport);
  });

  it("exports special blocks, mentions, wikilinks and tables identically", () => {
    const titles: Record<string, string> = golden.markdownExportSpecial.pageTitles;
    const titleOf = (id: string) => titles[id] ?? "";
    const tree = golden.markdownExportSpecial.tree as unknown as BlockTree;
    expect(blockTreeToMarkdown(tree, titleOf)).toBe(golden.markdownExportSpecial.expectedReadable);
    expect(blockTreeToMarkdown(tree, titleOf, undefined, wikilinkDescriber(titleOf))).toBe(golden.markdownExportSpecial.expectedWikilink);
    expect(readableDescriber(titleOf)({ kind: "page", page_id: "missing" }).label).toBe("Untitled");
  });

  it("linearizes and exports Canvas pages identically", () => {
    const titles: Record<string, string> = golden.canvasExport.pageTitles;
    const titleOf = (id: string) => titles[id] ?? "";
    const tree = golden.canvasExport.tree as unknown as BlockTree;
    expect(canvasTreeToMarkdown(tree, titleOf)).toBe(golden.canvasExport.expectedMarkdown);
  });

  it("evaluates database formulas identically", () => {
    const now = new Date(golden.formula.now);
    const props = golden.formula.properties as unknown as DatabaseProperty[];
    const row = golden.formula.row as unknown as NotePage;
    for (const tc of golden.formula.cases) {
      const res = previewFormula(tc.expr, row, props, undefined, now);
      if ("errorContains" in tc && tc.errorContains) {
        expect(res.error ?? "", tc.expr).toContain(tc.errorContains);
        expect(res.text, tc.expr).toBe(tc.text);
      } else {
        expect(res.error, tc.expr).toBeUndefined();
        expect(res.text, tc.expr).toBe(tc.text);
        if (typeof tc.value === "number") {
          expect(Object.is(res.value, -0) ? 0 : res.value, tc.expr).toBeCloseTo(tc.value, 10);
        } else {
          expect(res.value, tc.expr).toEqual(tc.value);
        }
      }
    }
    const totalProp = props.find((p) => p.id === "p_total")!;
    expect(evaluateFormula(row, totalProp, props, now).text).toBe("59.85");
  });

  it("filters, sorts, groups and computes footer calcs identically", () => {
    const props = golden.databaseView.properties as unknown as DatabaseProperty[];
    const rows = golden.databaseView.rows as unknown as NotePage[];
    const refTitles: Record<string, string> = golden.databaseView.refTitles;
    const pageTitle = (id: string) => refTitles[id];

    for (const sc of golden.databaseView.scenarios) {
      const got = viewRows(rows, sc.view as unknown as DatabaseView, props, sc.query, pageTitle);
      expect(got.map((r) => r.id), sc.name).toEqual(sc.expectedIds);
    }

    const groups = viewGroups(rows, golden.databaseView.groupByMultiSelect.view as unknown as DatabaseView, props);
    expect(groups.map((g) => ({ key: g.key, seed: g.seed, ids: g.rows.map((r) => r.id) }))).toEqual(
      golden.databaseView.groupByMultiSelect.expectedGroups,
    );

    for (const calc of golden.databaseView.calcs) {
      const prop = props.find((p) => p.id === calc.column);
      expect(calcValue(rows, calc.column, prop, calc.kind, props), `${calc.column}:${calc.kind}`).toBe(calc.expected);
    }
  });

  it("chunks and reassembles version history and preserves page-tree permissions", () => {
    const ver = golden.historyChunking.version as unknown as PageVersion;
    const parts = historyParts(ver);
    expect(parts.length).toBeGreaterThanOrEqual(1);
    const rebuilt = versionOfParts(parts.map((p) => [p.id, p.value] as const));
    expect(rebuilt).toEqual(ver);

    const restored = restoredPage(ver.snapshot, { ...ver.snapshot, parent_id: "new_parent", share_space_id: "sp_x" });
    expect(restored.parent_id).toBe("new_parent");
    expect(restored.share_space_id).toBe("sp_x");

    const writes = versionWrites(
      "pg_h1",
      { ver_1: { ...ver, pinned: undefined } },
      { ...ver, id: "ver_2", pinned: undefined, created_at: "2026-12-30T09:02:00.000Z", snapshot: { ...ver.snapshot, title: "新标题" } },
    );
    expect(writes).toHaveLength(1);
    expect(writes?.[0].type === "set" && writes[0].value.id).toBe("ver_1");

    // Rename preserves unaffected link spans across emoji boundary
    const carried = renamedTitle(
      { title: "🚀项目文档", title_content: [{ text: "🚀项目" }, { text: "文档", marks: { link: "https://a.com" } }] },
      "🚀新项目文档",
    );
    expect(carried.title_content).toEqual([
      { text: "🚀新项目" },
      { text: "文档", marks: { link: "https://a.com" } },
    ]);

    // MergePatch + WriteFor ignores block edited_at/edited_by metadata
    const patch = mergePatch({ a: 1, nested: { x: 1, y: 2 }, rm: true }, { a: 1, nested: { x: 1, z: 3 } });
    expect(patch).toEqual({ nested: { y: null, z: 3 }, rm: null });
    const w = writeFor(
      { collection: "blocks", id: "2_p1_b1" },
      { id: "b1", kind: "text", order: 1024, content: [{ text: "hi" }], edited_at: "2026-01-01", edited_by: "u1" } as unknown as RecordValue,
      { id: "b1", kind: "text", order: 1024, content: [{ text: "hi" }] } as unknown as RecordValue,
    );
    expect(w).toBeNull();
  });

  it("projects multi-plane records and enforces space isolation identically", () => {
    const planes = new Map<string, PlaneRecords>();
    const rawPlanes = golden.projector.planes as unknown as Record<string, Record<string, Record<string, RecordValue>>>;
    for (const [planeName, raw] of Object.entries(rawPlanes)) {
      const rec = emptyPlane();
      for (const [k, v] of Object.entries(raw.pages ?? {})) (rec.pages as Map<string, RecordValue>).set(k, v);
      for (const [k, v] of Object.entries(raw.blocks ?? {})) (rec.blocks as Map<string, RecordValue>).set(k, v);
      for (const [k, v] of Object.entries(raw.versions ?? {})) (rec.versions as Map<string, RecordValue>).set(k, v);
      for (const [k, v] of Object.entries(raw.page_events ?? {})) (rec.page_events as Map<string, RecordValue>).set(k, v);
      for (const [k, v] of Object.entries(raw.workspace_settings ?? {})) (rec.workspace_settings as Map<string, RecordValue>).set(k, v);
      planes.set(planeName, rec);
    }
    const projector = new Projector();
    const state = projector.project(planes);

    expect(Object.keys(state.pages).sort()).toEqual(golden.projector.expectedPageIds);
    expect(state.pages.p_shared_root.parent_id).toBe(golden.projector.expectedSharedRootParent);
    expect(state.pages.p_shared_root.title).toBe(golden.projector.expectedSharedRootTitle);
    expect(state.pages.p_priv.title).toBe(golden.projector.expectedPrivTitle);
    expect(state.pages.p_priv.title_content).toEqual([
      { text: "私人" },
      { text: "首页", marks: { link: "https://heinote.dev" } },
    ]);
    expect(Object.keys(state.pages.p_shared_child.block_tree?.by_id ?? {})).toEqual([golden.projector.expectedSharedChildAutoBlock]);
    expect(Object.keys(state.pages.p_canvas.block_tree?.by_id ?? {})).toHaveLength(golden.projector.expectedCanvasBlockCount);
    expect(state.roots).toEqual(golden.projector.expectedRoots);
    expect(state.preferences.theme).toBe(golden.projector.expectedTheme);
    expect(state.preferences.todo_color_labels).toEqual(golden.projector.expectedTodoColorLabels);
    expect(state.pageEvents.p_priv.ev1.merged).toBe(golden.projector.expectedEventMerged);

    // Page-tree helpers over projected state
    expect(pageAncestry(state.pages, "p_shared_child").map((p) => p.id)).toEqual(["p_priv", "p_shared_root", "p_shared_child"]);
    expect(spaceOfPage(state.pages, "p_shared_child")).toBe("space_1");
    expect(subtreeDescendantCounts(state.pages).get("p_priv")).toBe(2);
    expect(canMovePage(state.pages, { space_1: { role: "viewer" } }, "p_shared_child", "p_priv")).toBe(false);
    expect(canTrashPage(state.pages, { space_1: { role: "editor" } }, "p_shared_root")).toBe(false);
    expect(canTrashPage(state.pages, { space_1: { role: "owner" } }, "p_shared_root")).toBe(true);
  });
});
